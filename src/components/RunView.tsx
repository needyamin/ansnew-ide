import { useIde, type Engine, type JitMode } from '../state/ide';
import { Codicon } from './icons';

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
}: Props) {
  const { state } = useIde();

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
              onClick={onRun}
              disabled={!state.activePath}
              title="Run active file (F5)"
            >
              <Codicon name="play" size={14} />
              <span>Run and Debug</span>
            </button>
          )}
          <div className="runview__hint">Run the active .matrix or .mt file (F5)</div>
        </div>

        <div className="runview__section">
          <div className="runview__section-title">ENGINE</div>
          <EngineSwitcher />
        </div>

        <div className="runview__section">
          <div className="runview__section-title">ACTIONS</div>
          <div className="runview__actions">
            <button className="vsbutton vsbutton--secondary" onClick={onDebug} disabled={!state.activePath}>
              <Codicon name="debug-alt" size={14} />
              <span>Debug (DAP)</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onProfile} disabled={!state.activePath}>
              <Codicon name="graph" size={14} />
              <span>Profile</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onCoverage} disabled={!state.activePath}>
              <Codicon name="beaker" size={14} />
              <span>Measure Coverage</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onCompare} disabled={!state.activePath}>
              <Codicon name="split-horizontal" size={14} />
              <span>Compare All Engines</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onBuild} disabled={!state.activePath}>
              <Codicon name="tools" size={14} />
              <span>Build Native Executable</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onBundle} disabled={!state.activePath}>
              <Codicon name="package" size={14} />
              <span>Bundle to WebAssembly</span>
            </button>
            <button className="vsbutton vsbutton--secondary" onClick={onBytecode} disabled={!state.activePath}>
              <Codicon name="file-binary" size={14} />
              <span>Show Bytecode</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
