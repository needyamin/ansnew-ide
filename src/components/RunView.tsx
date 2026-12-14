import { useState } from 'react';
import type { DapStackFrame, DapVariable } from '../lib/dap';
import { useIde, type Engine, type JitMode } from '../state/ide';
import { isSpid3rSource } from './Editor';
import { Codicon } from './icons';

export interface LaunchConfig {
  args: string;
  stopOnEntry: boolean;
  envText: string;
}

export interface DebugSessionUiState {
  status: 'idle' | 'running' | 'paused';
  activeFrameId: number | null;
  location: { path: string; line: number } | null;
  frames: DapStackFrame[];
  variables: DapVariable[];
  watchLog: Array<{ expr: string; result: string; isError?: boolean }>;
}

export interface TestCaseResult {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface TestRunState {
  running: boolean;
  summary: string;
  cases: TestCaseResult[];
}

export function EngineSwitcher() {
  const { state, dispatch } = useIde();
  const vmSelected = state.engine === 'vm';

  return (
    <div className="runview__group">
      <label className="runview__label">
        <span>Execution Engine</span>
        <select
          className="vsselect"
          value={state.engine}
          onChange={(e) => dispatch({ type: 'setEngine', engine: e.target.value as Engine })}
          aria-label="Execution engine"
        >
          <option value="tree">Tree — AST interpreter</option>
          <option value="vm">VM — Tiered bytecode VM</option>
          <option value="native">Native — LLVM AOT binary</option>
        </select>
      </label>

      <label
        className="runview__label"
        title={
          vmSelected
            ? 'Tier-1 LLVM JIT mode. Auto is silently disabled under --prof, --coverage, --sandbox and --no-opt.'
            : 'JIT only applies to the VM engine'
        }
      >
        <span>JIT Mode {vmSelected ? '' : '(VM only)'}</span>
        <select
          className="vsselect"
          value={state.jit}
          disabled={!vmSelected}
          onChange={(e) => dispatch({ type: 'setJit', jit: e.target.value as JitMode })}
          aria-label="JIT mode"
        >
          <option value="off">off</option>
          <option value="auto">auto</option>
          <option value="eager">eager</option>
        </select>
      </label>
    </div>
  );
}

interface Props {
  onRun: () => void;
  onStop: () => void;
  onDebug: () => void;
  onProfile: () => void;
  onCoverage: () => void;
  onCompare: () => void;
  onBuild: () => void;
  onBundle: () => void;
  onBytecode: () => void;
  launchConfig: LaunchConfig;
  onLaunchConfigChange: (next: LaunchConfig) => void;
  breakpoints: Record<string, number[]>;
  onRemoveBreakpoint: (path: string, line: number) => void;
  onJumpBreakpoint: (path: string, line: number) => void;
  debugState: DebugSessionUiState;
  onDebugContinue: () => void;
  onDebugPause: () => void;
  onDebugStepOver: () => void;
  onDebugStepInto: () => void;
  onDebugStepOut: () => void;
  onDebugStop: () => void;
  onSelectFrame: (frameId: number) => void;
  onEvaluateExpr: (expr: string) => void;
  testState: TestRunState;
  onRunTests: (filter?: string) => void;
}

export function RunView({
  onRun,
  onStop,
  onDebug,
  onProfile,
  onCoverage,
  onCompare,
  onBuild,
  onBundle,
  onBytecode,
  launchConfig,
  onLaunchConfigChange,
  breakpoints,
  onRemoveBreakpoint,
  onJumpBreakpoint,
  debugState,
  onDebugContinue,
  onDebugPause,
  onDebugStepOver,
  onDebugStepInto,
  onDebugStepOut,
  onDebugStop,
  onSelectFrame,
  onEvaluateExpr,
  testState,
  onRunTests,
}: Props) {
  const { state } = useIde();
  const [configOpen, setConfigOpen] = useState(false);
  const [evalInput, setEvalInput] = useState('');
  const [testFilter, setTestFilter] = useState('');

  const isSpid3r = isSpid3rSource(state.activePath);
  const bpEntries = Object.entries(breakpoints).flatMap(([path, lines]) =>
    lines.map((line) => ({ path, line }))
  );

  return (
    <>
      <div className="sidebar__header">
        <span>Run and Debug</span>
      </div>
      <div className="sidebar__scroll runview">
        <div className="runview__primary">
          {state.running ? (
            <button className="vsbutton vsbutton--danger" onClick={onStop} title="Stop (Shift+F5)">
              <Codicon name="debug-stop" size={14} />
              <span>Stop</span>
            </button>
          ) : (
            <button
              className="vsbutton"
              data-testid="runview-run-btn"
              onClick={onRun}
              disabled={!isSpid3r}
              title={isSpid3r ? 'Run active Spid3r file (F5)' : 'Open a .matrix, .mt, or magic file to run'}
            >
              <Codicon name="play" size={14} />
              <span>Run File (F5)</span>
            </button>
          )}
          <div className="runview__hint">
            {isSpid3r
              ? 'Run active .matrix / .mt file (output appears in Output panel)'
              : 'Open a .matrix, .mt, or magic file to enable Spid3r actions'}
          </div>
        </div>

        {debugState.status !== 'idle' && (
          <div className="runview__section debug-panel" data-testid="debug-toolbar">
            <div className="runview__section-title">
              DEBUGGER ({debugState.status === 'paused' ? 'PAUSED' : 'RUNNING'})
            </div>
            {debugState.location && (
              <div className="debug-loc">
                {debugState.location.path}:{debugState.location.line}
              </div>
            )}
            <div className="debug-toolbar">
              <button
                type="button"
                className="mini mini--primary"
                disabled={debugState.status !== 'paused'}
                onClick={onDebugContinue}
                title="Continue (F5)"
              >
                Continue
              </button>
              <button
                type="button"
                className="mini"
                disabled={debugState.status !== 'running'}
                onClick={onDebugPause}
                title="Pause"
              >
                Pause
              </button>
              <button
                type="button"
                className="mini"
                disabled={debugState.status !== 'paused'}
                onClick={onDebugStepOver}
                title="Step Over (F10)"
              >
                Over
              </button>
              <button
                type="button"
                className="mini"
                disabled={debugState.status !== 'paused'}
                onClick={onDebugStepInto}
                title="Step Into (F11)"
              >
                Into
              </button>
              <button
                type="button"
                className="mini"
                disabled={debugState.status !== 'paused'}
                onClick={onDebugStepOut}
                title="Step Out (Shift+F11)"
              >
                Out
              </button>
              <button
                type="button"
                className="mini mini--danger"
                onClick={onDebugStop}
                title="Stop Debugging (Shift+F5)"
              >
                Stop
              </button>
            </div>

            <div className="debug-sub">
              <div className="runview__section-title">CALL STACK</div>
              {debugState.frames.length === 0 ? (
                <div className="debug-empty">No stack frames</div>
              ) : (
                <div className="debug-list" data-testid="debug-callstack">
                  {debugState.frames.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className={`debug-row${debugState.activeFrameId === f.id ? ' is-active' : ''}`}
                      onClick={() => onSelectFrame(f.id)}
                    >
                      <span className="debug-row__name">{f.name}</span>
                      <span className="debug-row__meta">Ln {f.line}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="debug-sub">
              <div className="runview__section-title">VARIABLES</div>
              {debugState.variables.length === 0 ? (
                <div className="debug-empty">No local variables in frame</div>
              ) : (
                <div className="debug-list" data-testid="debug-variables">
                  {debugState.variables.map((v, idx) => (
                    <div key={`${v.name}-${idx}`} className="debug-row">
                      <span className="debug-row__name">{v.name}</span>
                      <span className="debug-row__meta" title={v.type || ''}>
                        {v.value}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="debug-sub">
              <div className="runview__section-title">DEBUG CONSOLE</div>
              {debugState.watchLog.length > 0 && (
                <div className="debug-eval__log">
                  {debugState.watchLog.map((entry, idx) => (
                    <div key={idx} className={`debug-eval__item${entry.isError ? ' is-error' : ''}`}>
                      <div>&gt; {entry.expr}</div>
                      <div>{entry.result}</div>
                    </div>
                  ))}
                </div>
              )}
              <form
                className="debug-eval__form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const expr = evalInput.trim();
                  if (!expr) return;
                  onEvaluateExpr(expr);
                  setEvalInput('');
                }}
              >
                <input
                  className="vsinput"
                  value={evalInput}
                  onChange={(e) => setEvalInput(e.target.value)}
                  placeholder="Evaluate expression…"
                  aria-label="Evaluate expression in debugger"
                />
                <button type="submit" className="mini">
                  Eval
                </button>
              </form>
            </div>
          </div>
        )}

        <div className="runview__section">
          <div className="runview__section-title">ENGINE</div>
          <EngineSwitcher />
        </div>

        <div className="runview__section">
          <div className="runview__section-title">ACTIONS</div>
          <div className="runview__actions">
            <button
              className="vsbutton vsbutton--secondary"
              data-testid="runview-debug-btn"
              onClick={onDebug}
              disabled={!isSpid3r || debugState.status !== 'idle'}
            >
              <Codicon name="debug-alt" size={14} />
              <span>Debug (DAP)</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onProfile} disabled={!isSpid3r}>
              <Codicon name="graph" size={14} />
              <span>Profile</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onCoverage} disabled={!isSpid3r}>
              <Codicon name="beaker" size={14} />
              <span>Measure Coverage</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onCompare} disabled={!isSpid3r}>
              <Codicon name="split-horizontal" size={14} />
              <span>Compare All Engines</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onBuild} disabled={!isSpid3r}>
              <Codicon name="tools" size={14} />
              <span>Build Native Executable</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onBundle} disabled={!isSpid3r}>
              <Codicon name="package" size={14} />
              <span>Bundle to WebAssembly</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onBytecode} disabled={!isSpid3r}>
              <Codicon name="file-binary" size={14} />
              <span>Show Bytecode</span>
            </button>
          </div>
        </div>

        <div className="runview__section">
          <button
            type="button"
            className="runview__collapse-btn"
            onClick={() => setConfigOpen((v) => !v)}
          >
            <Codicon name={configOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>LAUNCH CONFIG</span>
          </button>
          {configOpen && (
            <div className="debug-config">
              <label className="panel__check">
                <input
                  type="checkbox"
                  checked={launchConfig.stopOnEntry}
                  onChange={(e) => onLaunchConfigChange({ ...launchConfig, stopOnEntry: e.target.checked })}
                />
                <span>Stop on entry (DAP)</span>
              </label>
              <label className="runview__label">
                <span>CLI Arguments</span>
                <input
                  className="vsinput"
                  value={launchConfig.args}
                  onChange={(e) => onLaunchConfigChange({ ...launchConfig, args: e.target.value })}
                  placeholder="--port 8080 foo"
                />
              </label>
              <label className="runview__label">
                <span>Environment (KEY=VALUE per line)</span>
                <textarea
                  className="vsinput debug-config__env"
                  rows={2}
                  value={launchConfig.envText}
                  onChange={(e) => onLaunchConfigChange({ ...launchConfig, envText: e.target.value })}
                  placeholder="SPID3R_ENV=dev"
                />
              </label>
            </div>
          )}
        </div>

        <div className="runview__section">
          <div className="runview__section-title">BREAKPOINTS ({bpEntries.length})</div>
          {bpEntries.length === 0 ? (
            <div className="debug-empty">Click editor gutter next to line numbers to set breakpoints.</div>
          ) : (
            <div className="debug-list" data-testid="breakpoints-list">
              {bpEntries.map((bp) => (
                <div key={`${bp.path}:${bp.line}`} className="debug-row">
                  <button
                    type="button"
                    className="debug-row__jump"
                    onClick={() => onJumpBreakpoint(bp.path, bp.line)}
                    title={`${bp.path}:${bp.line}`}
                  >
                    {bp.path}:{bp.line}
                  </button>
                  <button
                    type="button"
                    className="iconbtn"
                    title="Remove Breakpoint"
                    onClick={() => onRemoveBreakpoint(bp.path, bp.line)}
                  >
                    <Codicon name="close" size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="runview__section">
          <div className="runview__section-title">TESTS (SPID3R TEST)</div>
          <div className="debug-eval__form">
            <input
              className="vsinput"
              value={testFilter}
              onChange={(e) => setTestFilter(e.target.value)}
              placeholder="Filter tests (optional)…"
              aria-label="Test filter"
            />
            <button
              type="button"
              className="mini mini--primary"
              data-testid="runview-tests-btn"
              disabled={testState.running}
              onClick={() => onRunTests(testFilter.trim() || undefined)}
            >
              {testState.running ? 'Running…' : 'Run Tests'}
            </button>
          </div>
          {testState.summary && (
            <div className="debug-test-summary" data-testid="test-results-summary">
              {testState.summary}
            </div>
          )}
          {testState.cases.length > 0 && (
            <div className="debug-list">
              {testState.cases.map((tc, i) => (
                <div key={i} className="debug-row">
                  <span className={`debug-badge debug-badge--${tc.ok ? 'ok' : 'bad'}`}>
                    {tc.ok ? 'PASS' : 'FAIL'}
                  </span>
                  <span className="debug-row__name" title={tc.detail || ''}>
                    {tc.name}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
