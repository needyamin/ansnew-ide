import { useEffect, useRef, useState } from 'react';
import { Codicon } from './icons';

export type MenuItem =
  | {
      label: string;
      keybinding?: string;
      checked?: boolean;
      disabled?: boolean;
      run: () => void;
    }
  | 'separator';

export interface TopMenu {
  label: string;
  items: MenuItem[];
}

interface Props {
  menus: TopMenu[];
}

export function MenuBar({ menus }: Props) {
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  const [activeItem, setActiveItem] = useState<number>(0);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [mobileSubIdx, setMobileSubIdx] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenIdx(null);
        setMobileOpen(false);
        setMobileSubIdx(null);
      }
    };
    const onBlur = () => {
      setOpenIdx(null);
      setMobileOpen(false);
      setMobileSubIdx(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const activeItemRef = useRef(activeItem);
  activeItemRef.current = activeItem;

  useEffect(() => {
    if (openIdx === null) return;
    const items = menus[openIdx]?.items ?? [];
    const firstAction = items.findIndex((x) => x !== 'separator' && !x.disabled);
    setActiveItem(firstAction >= 0 ? firstAction : 0);
  }, [openIdx, menus]);

  useEffect(() => {
    if (openIdx === null && !mobileOpen) return;

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenIdx(null);
        setMobileOpen(false);
        setMobileSubIdx(null);
        return;
      }
      if (openIdx === null) return;
      const items = menus[openIdx]?.items ?? [];
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setOpenIdx((idx) => (idx === null ? 0 : (idx + 1) % menus.length));
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setOpenIdx((idx) => (idx === null ? 0 : (idx - 1 + menus.length) % menus.length));
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (items.length === 0) return;
        let next = activeItemRef.current;
        for (let step = 0; step < items.length; step++) {
          next = (next + 1) % items.length;
          const it = items[next];
          if (it !== 'separator' && !it.disabled) {
            setActiveItem(next);
            break;
          }
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (items.length === 0) return;
        let prev = activeItemRef.current;
        for (let step = 0; step < items.length; step++) {
          prev = (prev - 1 + items.length) % items.length;
          const it = items[prev];
          if (it !== 'separator' && !it.disabled) {
            setActiveItem(prev);
            break;
          }
        }
        return;
      }
      if (e.key === 'Enter') {
        const it = items[activeItemRef.current];
        if (it && it !== 'separator' && !it.disabled) {
          e.preventDefault();
          setOpenIdx(null);
          it.run();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openIdx, mobileOpen, menus]);

  return (
    <div className="menubar" ref={rootRef}>
      <div className="menubar__full">
        {menus.map((m, i) => {
          const isOpen = openIdx === i;
          return (
            <div key={m.label} className="menubar__entry">
              <button
                type="button"
                className={`menubar__btn${isOpen ? ' menubar__btn--open' : ''}`}
                onClick={() => setOpenIdx(isOpen ? null : i)}
                onMouseEnter={() => {
                  if (openIdx !== null && openIdx !== i) setOpenIdx(i);
                }}
                aria-expanded={isOpen}
              >
                {m.label}
              </button>
              {isOpen && (
                <div className="menu" role="menu">
                  {m.items.map((item, idx) =>
                    item === 'separator' ? (
                      <div key={`sep-${idx}`} className="menu__sep" role="separator" />
                    ) : (
                      <button
                        key={`${item.label}-${idx}`}
                        type="button"
                        role="menuitem"
                        disabled={item.disabled}
                        className={`menu__item${idx === activeItem ? ' menu__item--active' : ''}`}
                        onMouseEnter={() => setActiveItem(idx)}
                        onClick={() => {
                          setOpenIdx(null);
                          item.run();
                        }}
                      >
                        <span className="menu__check">
                          {item.checked ? <Codicon name="check" size={14} /> : null}
                        </span>
                        <span className="menu__label">{item.label}</span>
                        {item.keybinding && <span className="menu__key">{item.keybinding}</span>}
                      </button>
                    )
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="menubar__compact">
        <button
          type="button"
          className={`iconbtn${mobileOpen ? ' iconbtn--active' : ''}`}
          title="Application Menu"
          onClick={() => {
            setMobileOpen((v) => !v);
            setMobileSubIdx(null);
          }}
        >
          <Codicon name="menu" size={16} />
        </button>
        {mobileOpen && (
          <div className="menu" role="menu">
            {mobileSubIdx === null ? (
              menus.map((m, idx) => (
                <button
                  key={m.label}
                  type="button"
                  role="menuitem"
                  className="menu__item"
                  onClick={() => setMobileSubIdx(idx)}
                >
                  <span className="menu__check" />
                  <span className="menu__label">{m.label}</span>
                  <span className="menu__key">
                    <Codicon name="chevron-right" size={13} />
                  </span>
                </button>
              ))
            ) : (
              <>
                <button
                  type="button"
                  className="menu__item"
                  onClick={() => setMobileSubIdx(null)}
                >
                  <span className="menu__check">
                    <Codicon name="chevron-left" size={13} />
                  </span>
                  <span className="menu__label">{menus[mobileSubIdx]?.label}</span>
                </button>
                <div className="menu__sep" />
                {menus[mobileSubIdx]?.items.map((item, idx) =>
                  item === 'separator' ? (
                    <div key={`msep-${idx}`} className="menu__sep" />
                  ) : (
                    <button
                      key={`${item.label}-${idx}`}
                      type="button"
                      disabled={item.disabled}
                      className="menu__item"
                      onClick={() => {
                        setMobileOpen(false);
                        setMobileSubIdx(null);
                        item.run();
                      }}
                    >
                      <span className="menu__check">
                        {item.checked ? <Codicon name="check" size={14} /> : null}
                      </span>
                      <span className="menu__label">{item.label}</span>
                      {item.keybinding && <span className="menu__key">{item.keybinding}</span>}
                    </button>
                  )
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
