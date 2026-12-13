/**
 * Dual-Master Model Pool (ai_plan.html Phase 1).
 *
 * Orchestrates Bonsai 9B Llama (`ternary-bonsai-2-9b-q2_0`) as Chief Architect,
 * Diagnostician & Adversarial Reviewer alongside Qwen2.5-Coder 7B
 * (`qwen2.5-coder-7b-q4km`) as Staff Code Synthesis & Repair Engineer.
 *
 * Automatically chooses between:
 *  - `dual-hot` (>= 16 GB RAM + sufficient free memory): keeps two dedicated
 *    llama-server processes resident (architect on 8191, coder on 8192) with a
 *    serialized execution mutex so CPU threads never thrash.
 *  - `phase-multiplexed` (8-15 GB RAM or tight free memory): stops the inactive
 *    slot before starting the requested one, capping KV to 8192 on 8 GB hosts.
 */
import { AiRuntime } from './runtime.js';
import { getConfig } from './config.js';
import { hardwareInfo, KV_MARGIN } from './hardware.js';

export const ARCHITECT_MODEL_ID = 'ternary-bonsai-2-9b-q2_0';
export const CODER_MODEL_ID = 'qwen2.5-coder-7b-q4km';

const DEFAULT_BYTES = {
  [ARCHITECT_MODEL_ID]: 2556640128,
  [CODER_MODEL_ID]: 4683073536,
};

function stripJsonFences(raw) {
  const s = String(raw ?? '').trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(s);
  return match ? match[1].trim() : s;
}

/**
 * Selects Dual-Resident Hot Pool vs Phase-Multiplexed Engine based on live
 * hardware capacity, model sizes, and user/runtime config overrides.
 */
export function selectPoolMode(hw = hardwareInfo(), cfg = getConfig(), models = []) {
  const architectModelId = cfg?.architectModelId || ARCHITECT_MODEL_ID;
  const coderModelId = cfg?.coderModelId || CODER_MODEL_ID;

  const findBytes = (id) => {
    const found = (Array.isArray(models) ? models : []).find((m) => m?.id === id);
    const b = Number(found?.manifestBytes ?? found?.bytes ?? 0);
    return b > 0 ? b : (DEFAULT_BYTES[id] ?? 3.5e9);
  };

  const archBytes = findBytes(architectModelId);
  const coderBytes = findBytes(coderModelId);
  const archRequired = Math.round(archBytes * (1 + KV_MARGIN));
  const coderRequired = Math.round(coderBytes * (1 + KV_MARGIN));
  const combinedRequiredBytes = archRequired + coderRequired;

  const totalBytes = Number(hw?.totalMemoryBytes) || 0;
  const freeBytes = Number(hw?.freeMemoryBytes) || 0;
  const totalRamGB = Math.round((totalBytes / 1024 ** 3) * 10) / 10;
  const maxCtxOverride = totalRamGB > 0 && totalRamGB < 11.5 ? 8192 : null;

  const requested = cfg?.poolMode || 'auto';
  if (requested === 'dual-hot' || requested === 'phase-multiplexed') {
    return {
      mode: requested,
      architectModelId,
      coderModelId,
      maxCtxOverride,
      combinedRequiredBytes,
      freeBytes,
      totalRamGB,
      reason: `explicit poolMode=${requested}`,
    };
  }

  const fitsBothHot = totalRamGB >= 15.5 && freeBytes > combinedRequiredBytes;
  const mode = fitsBothHot ? 'dual-hot' : 'phase-multiplexed';
  const reason = fitsBothHot
    ? `${totalRamGB} GB RAM & ${Math.round(freeBytes / 1e8) / 10} GB free >= ${Math.round(combinedRequiredBytes / 1e8) / 10} GB combined RSS`
    : `RAM profile (${totalRamGB} GB total, ${Math.round(freeBytes / 1e8) / 10} GB free) uses safe phase-multiplexed switching`;

  return {
    mode,
    architectModelId,
    coderModelId,
    maxCtxOverride,
    combinedRequiredBytes,
    freeBytes,
    totalRamGB,
    reason,
  };
}

export class DualModelPool {
  #lock = Promise.resolve();

  constructor({
    onLog = () => {},
    architectRuntime = null,
    coderRuntime = null,
    hwProvider = hardwareInfo,
    modelsProvider = () => [],
    cfgProvider = getConfig,
  } = {}) {
    this.onLog = onLog;
    this.hwProvider = hwProvider;
    this.modelsProvider = modelsProvider;
    this.cfgProvider = cfgProvider;

    this.architectRuntime =
      architectRuntime ?? new AiRuntime({ onLog, portStart: 8191 });
    this.coderRuntime =
      coderRuntime ?? new AiRuntime({ onLog, portStart: 8192 });

    this.swapCount = 0;
    this.activeRole = null;
    this.modeInfo = null;
  }

  normalizeRole(role) {
    const r = String(role || '').toLowerCase().trim();
    if (r === 'architect' || r === 'bonsai' || r === 'planner' || r === 'reviewer') {
      return 'architect';
    }
    if (r === 'coder' || r === 'qwen' || r === 'editor' || r === 'debugger') {
      return 'coder';
    }
    throw new Error(`unknown model pool role: ${role}`);
  }

  #withLock(fn) {
    const run = this.#lock.then(fn, fn);
    this.#lock = run.catch(() => {});
    return run;
  }

  async #resolveModeInfo() {
    const hw = this.hwProvider();
    const cfg = this.cfgProvider();
    const models = await Promise.resolve(this.modelsProvider());
    const archSt = typeof this.architectRuntime.status === 'function' ? this.architectRuntime.status() : {};
    const coderSt = typeof this.coderRuntime.status === 'function' ? this.coderRuntime.status() : {};
    const alreadyAllocated =
      (archSt.phase === 'ready' ? Number(archSt.residentBytes || 0) : 0) +
      (coderSt.phase === 'ready' ? Number(coderSt.residentBytes || 0) : 0);
    const adjustedHw = {
      ...hw,
      freeMemoryBytes: Number(hw?.freeMemoryBytes || 0) + alreadyAllocated,
    };
    this.modeInfo = selectPoolMode(adjustedHw, cfg, models);
    return this.modeInfo;
  }

  async acquire(role) {
    const normalized = this.normalizeRole(role);
    const info = await this.#resolveModeInfo();
    const targetSlot = normalized === 'architect' ? this.architectRuntime : this.coderRuntime;
    const otherSlot = normalized === 'architect' ? this.coderRuntime : this.architectRuntime;
    const targetModelId = normalized === 'architect' ? info.architectModelId : info.coderModelId;

    if (info.mode === 'phase-multiplexed') {
      const otherSt = typeof otherSlot.status === 'function' ? otherSlot.status() : { phase: otherSlot.phase };
      if (otherSt.phase === 'ready' || otherSt.phase === 'starting') {
        await otherSlot.stop();
        this.swapCount += 1;
        this.onLog(`[ai-pool] phase-multiplexed swap #${this.swapCount} -> ${normalized} (${targetModelId})`);
      }
    }

    await targetSlot.ensureModelStarted(targetModelId, {
      ctxTokensOverride: info.maxCtxOverride,
    });
    this.activeRole = normalized;
    return { slot: targetSlot, role: normalized, modelId: targetModelId, modeInfo: info };
  }

  async generateForRole(role, opts = {}) {
    return this.#withLock(async () => {
      const { slot } = await this.acquire(role);
      return slot.generate(opts);
    });
  }

  async generateJson(role, { jsonSchema, schemaName = 'spid3r_schema', messages, maxTokens, ...opts } = {}) {
    const schemaSummary =
      jsonSchema && typeof jsonSchema === 'object'
        ? JSON.stringify({
            required: jsonSchema.required ?? [],
            properties: Object.fromEntries(
              Object.entries(jsonSchema.properties ?? {}).map(([k, v]) => [k, v?.type ?? 'any'])
            ),
          })
        : null;

    let preparedMessages = messages;
    if (Array.isArray(messages) && schemaSummary) {
      const schemaHint = `Output strictly valid JSON matching this schema (${schemaName}): ${schemaSummary}`;
      if (messages[0]?.role === 'system') {
        preparedMessages = [
          { ...messages[0], content: `${messages[0].content}\n\n${schemaHint}` },
          ...messages.slice(1),
        ];
      } else {
        preparedMessages = [{ role: 'system', content: schemaHint }, ...messages];
      }
    }

    const thinkingOn = opts.chatTemplateKwargs?.enable_thinking === true;
    const effectiveMaxTokens = thinkingOn
      ? Math.max(Number(maxTokens || 0), 1600)
      : maxTokens ?? 1024;

    let res = await this.generateForRole(role, {
      ...opts,
      messages: preparedMessages,
      maxTokens: effectiveMaxTokens,
      jsonSchema,
      schemaName,
    });
    let combinedReasoning = res.reasoning ?? '';

    // If Bonsai spent the entire budget in reasoning_content before emitting content,
    // immediately materialize its reasoning into constrained JSON with thinking disabled.
    if (!String(res.text ?? '').trim() && combinedReasoning.trim() && Array.isArray(preparedMessages)) {
      this.onLog(`[ai-pool] ${role} exhausted budget while thinking; materializing reasoning to JSON`);
      const followup = [
        ...preparedMessages,
        {
          role: 'user',
          content:
            `Use your completed analysis below and output ONLY the final JSON object (no commentary):\n\n` +
            combinedReasoning.slice(-2400),
        },
      ];
      res = await this.generateForRole(role, {
        ...opts,
        messages: followup,
        maxTokens: Math.max(512, Number(maxTokens || 512)),
        chatTemplateKwargs: { ...(opts.chatTemplateKwargs ?? {}), enable_thinking: false },
        jsonSchema,
        schemaName,
      });
    }

    const cleaned = stripJsonFences(res.text);
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (err) {
      throw Object.assign(
        new Error(`structured JSON parse failed (${role}): ${err.message}`),
        { raw: res.text, reasoning: combinedReasoning }
      );
    }
    if (Array.isArray(jsonSchema?.required)) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`structured JSON must be an object requiring [${jsonSchema.required.join(', ')}]`);
      }
      for (const key of jsonSchema.required) {
        if (!(key in parsed)) {
          throw new Error(`structured JSON missing required property "${key}"`);
        }
      }
    }
    return {
      ok: true,
      data: parsed,
      raw: res.text,
      reasoning: combinedReasoning,
      perf: res,
    };
  }

  status() {
    return {
      activeRole: this.activeRole,
      swapCount: this.swapCount,
      modeInfo: this.modeInfo,
      architect: this.architectRuntime.status(),
      coder: this.coderRuntime.status(),
    };
  }

  async stopAll() {
    await this.#withLock(async () => {
      await Promise.all([
        this.architectRuntime.stop().catch(() => {}),
        this.coderRuntime.stop().catch(() => {}),
      ]);
      this.activeRole = null;
    });
  }

  shutdown() {
    this.architectRuntime.shutdown?.();
    this.coderRuntime.shutdown?.();
    this.activeRole = null;
  }
}
