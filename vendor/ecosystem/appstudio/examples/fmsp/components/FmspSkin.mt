// workspace/fmsp/components/FmspSkin.mt
// Authentic "Documents by Readdle" inspired design system for every FMSP screen.
// Scoped to :root and body (never relies on #spid3r-root) so styles apply identically
// on desktop WebView2, web/WASM builds, and headless HTML renders.

import "studio/Theme" as Theme;
import "studio/Bridge" as Bridge;

fn skin_styles() -> string {
    return r":root{--fmsp-canvas:#F2F2F7;--fmsp-surface:#FFFFFF;--fmsp-surface-low:#F8F8FA;--fmsp-surface-mid:#EEEEF2;--fmsp-surface-high:#E5E5EA;--fmsp-text:#1C1C1E;--fmsp-text-muted:#6E6E73;--fmsp-text-subtle:#8E8E93;--fmsp-border:#E5E5EA;--fmsp-border-strong:#D1D1D6;--fmsp-primary:#007AFF;--fmsp-primary-hover:#0066D6;--fmsp-primary-tint:rgba(0,122,255,0.11);--fmsp-success:#28A745;--fmsp-danger:#FF3B30;--fmsp-folder:#2F80ED;--fmsp-folder-tint:#EBF3FF;--fmsp-pdf:#EF4444;--fmsp-pdf-tint:#FEE2E2;--fmsp-sheet:#10B981;--fmsp-sheet-tint:#D1FAE5;--fmsp-archive:#8B5CF6;--fmsp-archive-tint:#EDE9FE;}
html,body{background:var(--fmsp-canvas);color:var(--fmsp-text);font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;-webkit-font-smoothing:antialiased;height:100%;height:100dvh;max-width:100vw;overflow:hidden;}
body,#spid3r-root{width:100%;max-width:100vw;height:100%;height:100dvh;display:flex;flex-direction:column;margin:0 auto;background:var(--fmsp-canvas);color:var(--fmsp-text);position:relative;overflow:hidden;}
body .page{width:100%;max-width:100%;margin:0 auto;padding:calc(10px + env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) calc(24px + env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));gap:12px;background:var(--fmsp-canvas);overflow-x:hidden;overflow-y:auto;flex:1;animation:none !important;transform:none !important;}
body .page.has-nav{padding-top:12px;}
body .page.flush{padding:0 0 calc(24px + env(safe-area-inset-bottom));}
body .navbar{width:100%;margin:0;padding:8px 4px 10px;gap:10px;background:transparent;border-bottom:0;position:static;}
body .navbar-title{font-size:24px;line-height:30px;font-weight:700;letter-spacing:-0.4px;color:var(--fmsp-text);}
body .navbar-actions{gap:8px;flex:none;}
body .fmsp-brand-bar{display:flex;align-items:center;gap:10px;padding:4px 6px 8px;}
body .fmsp-brand-icon{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:9px;background:linear-gradient(145deg,#2F80ED,#007AFF);color:#fff;font-size:17px;box-shadow:0 2px 8px rgba(0,122,255,0.28);flex:none;}
body .fmsp-brand-title{font-size:18px;line-height:22px;font-weight:700;letter-spacing:-0.3px;color:var(--fmsp-text);}
body .fmsp-brand-sub{font-size:11px;line-height:14px;color:var(--fmsp-text-subtle);font-weight:500;}
body .fmsp-search{display:flex;align-items:center;gap:8px;width:100%;min-height:36px;padding:4px 12px;border:1px solid transparent;border-radius:10px;background:var(--fmsp-surface-mid);color:var(--fmsp-text-muted);transition:border-color .12s ease,background-color .12s ease,box-shadow .12s ease;}
body .fmsp-search:focus-within{border-color:var(--fmsp-primary);background:var(--fmsp-surface);box-shadow:0 0 0 3px var(--fmsp-primary-tint);}
body .fmsp-search .field{flex:1;min-width:0;width:auto;min-height:26px;height:26px;padding:0;border:0;border-radius:0;background:transparent;box-shadow:none;font-size:13.5px;line-height:20px;color:var(--fmsp-text);}
body .fmsp-search .field::placeholder{color:var(--fmsp-text-subtle);}
body .fmsp-search .field:focus{border:0;box-shadow:none;}
body .fmsp-side-group{display:flex;flex-direction:column;gap:2px;}
body .fmsp-side-head{padding:8px 10px 4px;font-size:11px;line-height:14px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:var(--fmsp-text-subtle);}
body .fmsp-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 2px 0;}
body .fmsp-section-title{font-size:17px;line-height:22px;font-weight:700;letter-spacing:-0.25px;color:var(--fmsp-text);}
body .fmsp-section-meta{font-size:12px;line-height:16px;font-weight:600;color:var(--fmsp-text-subtle);font-variant-numeric:tabular-nums;}
body .card,body .fmsp-card{background:var(--fmsp-surface);border:1px solid var(--fmsp-border);border-radius:14px;padding:12px;box-shadow:0 1px 3px rgba(0,0,0,0.03);gap:8px;}
body .fmsp-card-interactive{cursor:pointer;transition:background-color .12s ease,transform .1s ease;}
body .fmsp-card-interactive:hover{background:var(--fmsp-surface-low);}
body .fmsp-card-interactive:active{transform:scale(.988);}
body .grid,body .fmsp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;min-width:0;}
body .row{align-items:center;}
body .title{font-size:15.5px;line-height:21px;font-weight:600;letter-spacing:-0.15px;color:var(--fmsp-text);}
body .subtitle{font-size:18px;line-height:24px;font-weight:700;letter-spacing:-0.25px;}
body .body{font-size:14px;line-height:20px;}
body .caption,body .muted{font-size:12px;line-height:16px;color:var(--fmsp-text-muted);}
body .mono{font-family:ui-monospace,'SF Mono','Cascadia Mono',Menlo,Consolas,monospace;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;}
body .field{min-height:40px;padding:8px 12px;border:1px solid var(--fmsp-border-strong);border-radius:10px;background:var(--fmsp-surface);font-size:14px;line-height:20px;color:var(--fmsp-text);}
body .field:focus{border-color:var(--fmsp-primary);box-shadow:0 0 0 3px var(--fmsp-primary-tint);}
body .btn{min-height:36px;padding:7px 14px;border-radius:10px;font-size:13.5px;line-height:18px;font-weight:600;transition:background-color .12s ease,transform .08s ease;white-space:nowrap;}
body .btn.primary,body .iconbtn.primary{background:var(--fmsp-primary);color:#fff;}
body .btn.primary:hover{background:var(--fmsp-primary-hover);}
body .btn.secondary{background:var(--fmsp-primary-tint);color:var(--fmsp-primary);}
body .btn.ghost{color:var(--fmsp-primary);background:transparent;}
body .btn.danger{background:var(--fmsp-danger);color:#fff;}
body .iconbtn{width:32px;height:32px;border-radius:8px;flex:none;font-size:15px;background:transparent;color:var(--fmsp-text-muted);transition:background-color .12s ease,color .12s ease;}
body .iconbtn:hover{background:var(--fmsp-surface-mid);color:var(--fmsp-text);}
body .iconbtn.surface{background:var(--fmsp-surface-mid);color:var(--fmsp-text);}
body .iconbtn.primary{background:var(--fmsp-primary);color:#fff;}
body .fmsp-icon-tile{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;flex:none;border-radius:11px;font-size:20px;line-height:1;background:var(--fmsp-surface-mid);color:var(--fmsp-primary);}
body .fmsp-icon-tile>*{font-size:inherit;line-height:inherit;color:inherit;}
body .fmsp-icon-tile.fmsp-folder{background:var(--fmsp-folder-tint);color:var(--fmsp-folder);}
body .fmsp-icon-tile.fmsp-pdf{background:var(--fmsp-pdf-tint);color:var(--fmsp-pdf);}
body .fmsp-icon-tile.fmsp-sheet{background:var(--fmsp-sheet-tint);color:var(--fmsp-sheet);}
body .fmsp-icon-tile.fmsp-archive{background:var(--fmsp-archive-tint);color:var(--fmsp-archive);}
body .fmsp-icon-tile.fmsp-media{background:#FFE4EF;color:#FF2D78;}
body .fmsp-icon-tile.fmsp-hub-photos{background:linear-gradient(145deg,#FFF1F2,#FEF3C7,#E0F2FE);color:#FF2D55;box-shadow:0 4px 14px rgba(0,0,0,0.06);}
body .fmsp-icon-tile.fmsp-hub-cloud{background:linear-gradient(145deg,#E0F2FE,#DBEAFE);color:#007AFF;box-shadow:0 4px 14px rgba(0,122,255,0.10);}
body .fmsp-row-thumb{width:34px;height:34px;border-radius:8px;object-fit:cover;flex:none;border:1px solid var(--fmsp-border);background:var(--fmsp-surface-low);}
body .fmsp-tile-thumb{width:100%;height:84px;border-radius:10px;object-fit:cover;border:1px solid var(--fmsp-border);background:var(--fmsp-surface);}
body .tile,body .fmsp-row{display:flex;align-items:center;gap:12px;min-width:0;padding:10px 12px;background:transparent;border:0;border-radius:10px;}
body .tile.pressable,body .fmsp-row[role='button']{cursor:pointer;}
body .tile.pressable:hover,body .fmsp-row[role='button']:hover{background:var(--fmsp-surface-low);}
body .tile-main,body .fmsp-row-main{flex:1;display:flex;flex-direction:column;gap:2px;min-width:0;}
body .tile-title,body .fmsp-row-title{font-size:14px;line-height:20px;font-weight:600;color:var(--fmsp-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .tile-sub,body .fmsp-row-meta{font-size:12px;line-height:16px;color:var(--fmsp-text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;}
body .fmsp-status{display:inline-flex;align-items:center;width:fit-content;flex:none;padding:2px 9px;border-radius:999px;background:var(--fmsp-primary-tint);color:var(--fmsp-primary);font-size:11.5px;line-height:16px;font-weight:600;}
body .fmsp-status.fmsp-status-ready{background:var(--fmsp-surface-mid);color:var(--fmsp-text-muted);}
body .badge{padding:3px 10px;border-radius:999px;font-size:11.5px;line-height:16px;font-weight:600;background:var(--fmsp-primary-tint);color:var(--fmsp-primary);}
body .divider{height:1px;margin:0;background:var(--fmsp-border);}
body .fab,body .fmsp-fab{position:fixed;right:18px;bottom:calc(88px + env(safe-area-inset-bottom));width:56px;height:56px;border-radius:50%;background:#FF9500 !important;color:#fff;font-size:28px;font-weight:400;box-shadow:0 8px 24px rgba(255,149,0,0.38);z-index:30;transition:transform .12s ease,background-color .12s ease;}
body .fab:hover,body .fmsp-fab:hover{background:#F08800 !important;transform:scale(1.05);}
body .tabbar{position:fixed;left:16px;right:16px;bottom:calc(12px + env(safe-area-inset-bottom));width:auto;max-width:440px;flex:none;margin:0 auto;padding:5px 6px;border-radius:999px;background:rgba(255,255,255,0.88);backdrop-filter:blur(22px);-webkit-backdrop-filter:blur(22px);border:1px solid rgba(0,0,0,0.07);box-shadow:0 10px 30px rgba(0,0,0,0.11);z-index:10 !important;}
body .tab{gap:2px;padding:6px 4px;border-radius:999px;font-size:11px;line-height:14px;font-weight:600;color:var(--fmsp-text-subtle);transition:background-color .15s ease,color .15s ease;}
body .tab .icon{font-size:20px;line-height:22px;}
body .tab.active{background:rgba(0,0,0,0.06);color:var(--fmsp-primary);}
body .dialog-wrap{padding:20px;background:rgba(0,0,0,0.36);backdrop-filter:blur(2px);z-index:9999 !important;}
body .dialog,body .fmsp-dialog{width:100%;max-width:420px;max-height:calc(100% - 40px);overflow-y:auto;padding:20px;border:1px solid var(--fmsp-border);border-radius:18px;background:var(--fmsp-surface);box-shadow:0 20px 50px rgba(0,0,0,0.18);gap:12px;}
body .dialog-title{font-size:18px;line-height:24px;font-weight:700;letter-spacing:-0.2px;color:var(--fmsp-text);}
body .dialog-body{font-size:13.5px;line-height:19px;color:var(--fmsp-text-muted);}
body .dialog-actions{display:flex;flex-direction:column;align-items:stretch;gap:8px;margin-top:4px;}
body .sheet-wrap{background:rgba(0,0,0,0.36);backdrop-filter:blur(2px);z-index:9999 !important;}
body .sheet,body .fmsp-sheet{width:100%;max-width:460px;margin:0 auto;padding:20px 18px calc(24px + env(safe-area-inset-bottom));border:1px solid var(--fmsp-border);border-bottom:0;border-radius:20px 20px 0 0;background:var(--fmsp-surface);box-shadow:0 -12px 32px rgba(0,0,0,0.14);gap:12px;}
body .toast,body .fmsp-toast{left:50%;right:auto;top:calc(12px + env(safe-area-inset-top));bottom:auto;z-index:80;width:calc(100% - 32px);max-width:420px;transform:translateX(-50%);padding:11px 16px;border-radius:12px;background:#1C1C1E;color:#fff;font-size:13.5px;font-weight:500;line-height:19px;box-shadow:0 10px 28px rgba(0,0,0,0.2);}
body .toast.info{background:var(--fmsp-primary);}
body .toast.success{background:var(--fmsp-success);}
body .toast.danger{background:var(--fmsp-danger);}
body .empty{padding:40px 16px;color:var(--fmsp-text-muted);}
body .empty .big{font-size:40px;line-height:1;}
body :focus-visible{outline:2px solid var(--fmsp-primary);outline-offset:2px;}
body .fmsp-workspace{display:flex;flex-direction:column;gap:12px;width:100%;min-width:0;}
body .fmsp-sidebar{display:flex;flex-direction:column;gap:8px;min-width:0;background:var(--fmsp-surface-low);border:1px solid var(--fmsp-border);border-radius:16px;padding:10px;}
body .fmsp-explorer{display:flex;flex-direction:column;gap:10px;min-width:0;background:var(--fmsp-surface);border:1px solid var(--fmsp-border);border-radius:16px;padding:12px;box-shadow:0 1px 4px rgba(0,0,0,0.04);}
body .fmsp-exp-top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;min-width:0;flex:0 0 auto;}
body .fmsp-exp-title{font-size:20px;line-height:26px;font-weight:700;letter-spacing:-0.35px;color:var(--fmsp-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .fmsp-breadcrumbs{flex:0 0 auto;width:100%;min-width:0;display:flex;align-items:center;gap:2px;overflow-x:auto;padding:3px 6px;border-radius:8px;background:var(--fmsp-surface-low);}
body .btn.fmsp-crumb{padding:3px 7px;min-height:26px;border-radius:6px;font-size:12.5px;font-weight:500;color:var(--fmsp-text-muted);background:transparent;white-space:nowrap;}
body .btn.fmsp-crumb:hover{background:var(--fmsp-surface);color:var(--fmsp-primary);}
body .fmsp-crumb-sep{color:var(--fmsp-border-strong);font-size:12px;padding:0 1px;user-select:none;flex:none;}
body .fmsp-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:4px 0 10px;border-bottom:1px solid var(--fmsp-border);flex:0 0 auto;}
body .fmsp-toolbar-group{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0;}
body .fmsp-seg{display:inline-flex;align-items:center;padding:3px;border-radius:9px;background:var(--fmsp-surface-mid);gap:2px;flex:none;}
body .btn.fmsp-seg-item{min-height:26px;padding:3px 10px;border-radius:7px;font-size:12px;font-weight:600;color:var(--fmsp-text-muted);background:transparent;border:0;white-space:nowrap;}
body .btn.fmsp-seg-active{background:var(--fmsp-surface);color:var(--fmsp-text);box-shadow:0 1px 3px rgba(0,0,0,0.1);}
body .btn.fmsp-pill{min-height:28px;padding:4px 10px;border-radius:8px;font-size:12px;font-weight:600;background:var(--fmsp-surface-low);color:var(--fmsp-text-muted);border:1px solid var(--fmsp-border);white-space:nowrap;}
body .btn.fmsp-pill:hover{border-color:var(--fmsp-primary);color:var(--fmsp-primary);background:var(--fmsp-surface);}
body .btn.fmsp-pill-active{background:var(--fmsp-primary-tint);color:var(--fmsp-primary);border-color:transparent;}
body .btn.primary.fmsp-pill-active{background:var(--fmsp-primary);color:#fff;}
body .fmsp-details-head{display:none;}
body .fmsp-win-list{display:flex;flex-direction:column;min-width:0;}
body .fmsp-win-row{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #F2F2F7;border-radius:10px;min-width:0;transition:background-color .1s ease;}
body .fmsp-win-row:hover{background:#F5F8FF;}
body .fmsp-win-cell-name{flex:1;min-width:0;cursor:pointer;display:flex;align-items:center;gap:10px;}
body .fmsp-win-name-col{flex:1;min-width:0;}
body .fmsp-win-name{font-size:13.5px;line-height:19px;font-weight:600;color:var(--fmsp-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .fmsp-win-sub-mobile{font-size:11.5px;line-height:15px;color:var(--fmsp-text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .fmsp-win-col{display:none;font-size:12.5px;line-height:18px;color:var(--fmsp-text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;}
body .fmsp-icon-sm{width:46px;height:46px;border-radius:12px;font-size:22px;}
body .fmsp-row-thumb{width:46px;height:46px;border-radius:11px;object-fit:cover;flex:none;border:1px solid var(--fmsp-border);background:var(--fmsp-surface-low);display:block;}
body .fmsp-icon-lg{width:68px;height:68px;border-radius:18px;font-size:34px;}
body .fmsp-tile-thumb{width:68px;height:68px;border-radius:16px;object-fit:cover;border:1px solid var(--fmsp-border);background:var(--fmsp-surface);display:block;}
body .fmsp-vid-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;overflow:hidden;background:#0F172A;}
body .fmsp-vid-wrap-row{width:46px;height:46px;border-radius:11px;border:1px solid var(--fmsp-border);}
body .fmsp-vid-wrap-tile{width:68px;height:68px;border-radius:16px;border:1px solid var(--fmsp-border);}
body .fmsp-vid-wrap video{width:100%;height:100%;object-fit:cover;display:block;border:none;border-radius:0;background:#0F172A;}
body .fmsp-vid-play{position:absolute;right:5px;bottom:5px;width:20px;height:20px;border-radius:50%;background:rgba(15,23,42,0.78);color:#FFFFFF;font-size:9px;display:inline-flex;align-items:center;justify-content:center;padding-left:2px;box-shadow:0 2px 6px rgba(0,0,0,0.3);pointer-events:none;}
body .fmsp-vid-wrap-row .fmsp-vid-play{right:3px;bottom:3px;width:16px;height:16px;font-size:8px;}
body .fmsp-doc-thumb{position:relative;width:68px;height:68px;border-radius:14px;background:#FFFFFF;border:1px solid var(--fmsp-border);box-shadow:0 2px 8px rgba(0,0,0,0.05);padding:7px 8px;overflow:hidden;text-align:left;display:flex;flex-direction:column;justify-content:flex-start;}
body .fmsp-doc-lines{font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:7.5px;line-height:1.35;color:#475569;white-space:pre-wrap;word-break:break-word;overflow:hidden;display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;}
body .fmsp-thumb-pill{position:absolute;right:5px;bottom:5px;padding:1px 5px;border-radius:5px;font-size:9px;font-weight:800;letter-spacing:0.03em;color:#FFFFFF;line-height:13px;}
body .fmsp-thumb-pill .caption{color:#FFFFFF;font-size:9px;font-weight:800;line-height:13px;}
body .fmsp-pill-code{background:#10B981;}
body .fmsp-pill-text{background:#3B82F6;}
body .fmsp-thumb-card{position:relative;display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;flex:none;border:1px solid rgba(0,0,0,0.06);overflow:hidden;}
body .fmsp-thumb-card-sm{width:46px;height:46px;border-radius:11px;font-size:19px;line-height:1;}
body .fmsp-thumb-card-lg{width:68px;height:68px;border-radius:16px;font-size:28px;line-height:1;}
body .fmsp-thumb-ext{font-size:9px;font-weight:800;letter-spacing:0.04em;line-height:11px;padding:1px 4px;border-radius:4px;background:rgba(255,255,255,0.82);color:inherit;}
body .fmsp-thumb-ext .caption{font-size:9px;font-weight:800;line-height:11px;color:inherit;}
body .fmsp-thumb-audio{background:linear-gradient(145deg,#FFE4EF,#FECDD3);color:#E11D48;}
body .fmsp-thumb-pdf{background:linear-gradient(145deg,#FEE2E2,#FECACA);color:#DC2626;}
body .fmsp-thumb-doc{background:linear-gradient(145deg,#DBEAFE,#BFDBFE);color:#1D4ED8;}
body .fmsp-thumb-sheet{background:linear-gradient(145deg,#D1FAE5,#A7F3D0);color:#047857;}
body .fmsp-thumb-slide{background:linear-gradient(145deg,#FEF3C7,#FDE68A);color:#B45309;}
body .fmsp-thumb-archive{background:linear-gradient(145deg,#EDE9FE,#DDD6FE);color:#6D28D9;}
body .fmsp-thumb-code{background:linear-gradient(145deg,#DCFCE7,#BBF7D0);color:#15803D;}
body .fmsp-thumb-text{background:linear-gradient(145deg,#F1F5F9,#E2E8F0);color:#334155;}
body .fmsp-win-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px 8px;min-width:0;padding:4px 0;}
body .fmsp-win-tile{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:4px;border:none !important;border-radius:14px;background:transparent !important;box-shadow:none !important;padding:6px 2px !important;transition:transform .1s ease,background-color .12s ease;}
body .fmsp-win-tile:active{transform:scale(.96);}
body .fmsp-hub-tile{cursor:pointer;text-align:center;}
body .fmsp-tile-hit{display:flex;flex-direction:column;align-items:center;text-align:center;cursor:pointer;padding:2px;min-width:0;width:100%;}
body .fmsp-tile-name{font-size:13.5px;line-height:17px;font-weight:600;color:var(--fmsp-text);width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:4px;text-align:center;}
body .fmsp-tile-sub{font-size:11.5px;line-height:15px;color:var(--fmsp-text-subtle);font-variant-numeric:tabular-nums;text-align:center;}
body .fmsp-tile-actions{justify-content:center;border-top:none;padding-top:0;opacity:0.75;}
body .fmsp-tile-actions .iconbtn{width:28px;height:20px;font-size:15px;border-radius:999px;background:rgba(0,0,0,0.04);}
body .fmsp-doc-header{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:2px 2px 6px;flex:0 0 auto;}
body .fmsp-doc-title{flex:1;text-align:center;font-size:18px;line-height:24px;font-weight:700;letter-spacing:-0.3px;color:var(--fmsp-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .iconbtn.fmsp-glass-circle{width:42px;height:42px;border-radius:50%;background:rgba(255,255,255,0.94);border:1px solid rgba(0,0,0,0.07);box-shadow:0 4px 14px rgba(0,0,0,0.08);color:var(--fmsp-text);font-size:22px;font-weight:600;}
body .fmsp-glass-pill{display:inline-flex;align-items:center;height:42px;padding:0 5px;border-radius:999px;background:rgba(255,255,255,0.94);border:1px solid rgba(0,0,0,0.07);box-shadow:0 4px 14px rgba(0,0,0,0.08);flex:none;}
body .iconbtn.fmsp-glass-pill-btn{width:34px;height:34px;border-radius:50%;color:var(--fmsp-text);font-size:17px;}
body .fmsp-mobile-search-wrap{display:flex;align-items:center;gap:6px;padding:0 2px 4px;}
body .fmsp-top-menu-backdrop{position:fixed;inset:0;width:100%;height:100%;background:transparent;z-index:85;border:none;padding:0;margin:0;border-radius:0;}
body .fmsp-top-menu{position:fixed;top:calc(62px + env(safe-area-inset-top));right:16px;width:248px;z-index:90;padding:8px;border-radius:22px;background:rgba(255,255,255,0.92);backdrop-filter:blur(26px);-webkit-backdrop-filter:blur(26px);border:1px solid rgba(0,0,0,0.07);box-shadow:0 18px 48px rgba(0,0,0,0.16);}
body .fmsp-top-menu-row{display:flex;align-items:center;gap:12px;padding:11px 12px;border-radius:14px;cursor:pointer;transition:background-color .1s ease;}
body .fmsp-top-menu-row:hover,body .fmsp-top-menu-row:active{background:rgba(0,0,0,0.05);}
body .fmsp-top-menu-ic{width:24px;text-align:center;font-size:17px;flex:none;}
body .fmsp-top-menu-label{font-size:15.5px;line-height:20px;font-weight:500;color:var(--fmsp-text);}
body .fmsp-top-menu-sub{font-size:12px;line-height:15px;color:var(--fmsp-text-subtle);}
body .fmsp-desktop-only{display:none;}
body .fmsp-place-row{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:9px;cursor:pointer;min-width:0;color:var(--fmsp-text);transition:background-color .1s ease,color .1s ease;}
body .fmsp-place-row:hover{background:var(--fmsp-surface-mid);}
body .fmsp-place-active{background:var(--fmsp-primary-tint);color:var(--fmsp-primary);font-weight:600;}
body .fmsp-place-active:hover{background:var(--fmsp-primary-tint);}
body .fmsp-place-label{flex:1;min-width:0;font-size:13.5px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .fmsp-place-count{font-size:11.5px;color:var(--fmsp-text-subtle);font-variant-numeric:tabular-nums;}
body .fmsp-viewer{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid var(--fmsp-border);border-radius:14px;background:var(--fmsp-surface-low);flex:0 0 auto;}
body .fmsp-viewer-img{max-width:100%;max-height:460px;object-fit:contain;border-radius:10px;background:var(--fmsp-surface);border:1px solid var(--fmsp-border);}
body .sheet{max-height:88dvh;overflow-y:auto;-webkit-overflow-scrolling:touch;}
body .fmsp-photo-dest-row{flex:none;display:flex;align-items:center;gap:6px;padding:6px 10px;border-radius:10px;background:var(--fmsp-surface-low);border:1px solid var(--fmsp-border);}
body .fmsp-photo-dest-row .mono{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}
body .fmsp-photo-albums{flex:none;flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;padding-bottom:4px;gap:6px;}
body .fmsp-photo-chip{flex:none;white-space:nowrap;}
body .fmsp-photo-body{flex:1 1 auto;min-height:140px;max-height:42dvh;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:2px 0;}
body .fmsp-photo-footer{flex:none;display:flex;gap:8px;padding-top:8px;border-top:1px solid var(--fmsp-border);}
body .fmsp-photo-footer .btn{flex:1;justify-content:center;}
body .fmsp-btn-disabled{opacity:0.55;}
body .fmsp-action-more{width:40px;height:40px;font-size:20px;font-weight:700;color:var(--fmsp-text-muted);}
body .fmsp-act-sheet-list{display:flex;flex-direction:column;gap:6px;max-height:58dvh;overflow-y:auto;-webkit-overflow-scrolling:touch;}
body .btn.fmsp-act-row{width:100%;justify-content:flex-start;min-height:44px;padding:10px 14px;border-radius:12px;font-size:14.5px;font-weight:600;}
body .fmsp-quick-seg{display:flex;gap:6px;width:100%;}
body .fmsp-picker-crumbs{flex:none;margin-bottom:2px;}
body .fmsp-viewer-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}
body .fmsp-viewer-head-acts{display:flex;flex-wrap:wrap;align-items:center;gap:6px;}
body .fmsp-photo-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;}
body .card.fmsp-photo-cell,body .fmsp-photo-cell{position:relative;aspect-ratio:1/1;padding:0 !important;margin:0;border-radius:8px;overflow:hidden;background:var(--fmsp-surface-low);border:2.5px solid transparent;box-shadow:none;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:transform .08s ease,border-color .1s ease;}
body .fmsp-photo-cell:active{transform:scale(.96);}
body .card.fmsp-photo-cell.fmsp-photo-picked,body .fmsp-photo-cell.fmsp-photo-picked{border-color:var(--fmsp-primary);}
body .fmsp-photo-img{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;}
body .fmsp-photo-vid{position:absolute;left:5px;bottom:5px;padding:2px 6px;border-radius:6px;background:rgba(0,0,0,.64);color:#fff;font-size:11px;font-weight:700;line-height:14px;pointer-events:none;}
body .fmsp-photo-vid .caption{color:#fff;font-size:11px;font-weight:700;}
body .fmsp-photo-chk{position:absolute;top:5px;right:5px;width:22px;height:22px;border-radius:50%;border:2px solid rgba(255,255,255,.92);background:rgba(0,0,0,.28);display:flex;align-items:center;justify-content:center;pointer-events:none;box-shadow:0 1px 4px rgba(0,0,0,.28);}
body .fmsp-photo-chk.fmsp-photo-chk-on{background:var(--fmsp-primary);border-color:#fff;}
body .fmsp-photo-chk .caption{color:#fff;font-size:12px;font-weight:800;line-height:1;}
body .fmsp-viewer-video{width:100%;max-height:480px;border-radius:12px;background:#000;display:block;}
body .fmsp-viewer-audio{width:100%;margin-top:8px;display:block;}
body .fmsp-viewer-pdf{width:100%;height:540px;border:1px solid var(--fmsp-border);border-radius:10px;background:var(--fmsp-surface);display:block;}
body .fmsp-media-host{width:100%;min-height:44px;}
body .fmsp-audio-card{gap:10px;}
body .fmsp-viewer-pre{margin:0;padding:14px;border-radius:10px;background:var(--fmsp-surface);border:1px solid var(--fmsp-border);font-family:ui-monospace,'SF Mono','Cascadia Mono',Menlo,Consolas,monospace;font-size:14px;line-height:1.55;white-space:pre-wrap;word-break:break-word;min-height:55dvh;max-height:72dvh;overflow-y:auto;}
body #fmsp-editor,body .fmsp-editor-area{width:100%;min-height:60dvh !important;height:60dvh;padding:14px;border-radius:10px;font-family:ui-monospace,'SF Mono','Cascadia Mono',Menlo,Consolas,monospace;font-size:14.5px;line-height:1.55;resize:vertical;}
body .fmsp-statusbar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:10px;margin-top:auto;border-top:1px solid var(--fmsp-border);font-size:12px;color:var(--fmsp-text-subtle);font-variant-numeric:tabular-nums;flex:0 0 auto;}
body .fmsp-conn-wrap{max-width:860px;width:100%;min-width:0;margin:0 auto;display:flex;flex-direction:column;gap:12px;}
body .fmsp-sel-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:8px 10px;border-radius:12px;background:var(--fmsp-primary-tint);border:1px solid rgba(0,122,255,.22);}
body .fmsp-sel-count{font-size:12.5px;font-weight:700;color:var(--fmsp-primary);margin-right:4px;}
body .btn.fmsp-pill-danger{background:rgba(255,59,48,.14);color:#FF3B30;border-color:transparent;}
body .fmsp-chk{width:22px;height:22px;border-radius:50%;border:2px solid #C7C7CC;background:#fff;display:inline-flex;align-items:center;justify-content:center;flex:none;font-size:12px;font-weight:800;color:#fff;}
body .fmsp-chk-on{background:var(--fmsp-primary);border-color:var(--fmsp-primary);color:#fff;}
body .fmsp-row-selected{background:var(--fmsp-primary-tint) !important;border-radius:10px;}
body .fmsp-tile-selected{border-color:var(--fmsp-primary) !important;background:var(--fmsp-primary-tint) !important;}
body .fmsp-tile-chk-row{width:100%;display:flex;align-items:center;}
body .fmsp-picker-places{display:flex;flex-wrap:wrap;gap:6px;padding-bottom:6px;border-bottom:1px solid var(--fmsp-border);}
body .fmsp-picker-list{max-height:240px;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:4px 0;}
body .fmsp-move-sheet-inner{display:flex;flex-direction:column;gap:12px;margin:-20px -18px -24px;padding:16px 16px calc(24px + env(safe-area-inset-bottom));background:#F2F2F7;border-radius:20px 20px 0 0;}
body .fmsp-move-header{display:flex;align-items:center;justify-content:space-between;gap:8px;}
body .fmsp-move-title{flex:1;text-align:center;font-size:17px;font-weight:700;color:#1C1C1E;letter-spacing:-0.2px;}
body .btn.fmsp-move-pill-btn{min-height:38px;padding:6px 16px;border-radius:999px;background:#FFFFFF;color:#1C1C1E;font-size:15px;font-weight:500;border:1px solid rgba(0,0,0,0.06);box-shadow:0 2px 8px rgba(0,0,0,0.06);}
body .iconbtn.fmsp-move-circle-btn{width:38px;height:38px;border-radius:50%;background:#FFFFFF;color:#6E6E73;font-size:14px;font-weight:700;border:1px solid rgba(0,0,0,0.06);box-shadow:0 2px 8px rgba(0,0,0,0.06);}
body .btn.fmsp-move-action-btn{min-height:38px;padding:6px 18px;border-radius:999px;background:#007AFF;color:#FFFFFF;font-size:15px;font-weight:600;box-shadow:0 3px 10px rgba(0,122,255,0.24);}
body .fmsp-move-sec-head{font-size:12px;font-weight:600;letter-spacing:0.05em;color:#6E6E73;padding:2px 12px 0;text-transform:uppercase;}
body .fmsp-move-group{background:#FFFFFF;border-radius:18px;overflow:hidden;border:1px solid rgba(0,0,0,0.04);}
body .fmsp-move-scroll{max-height:34dvh;overflow-y:auto;-webkit-overflow-scrolling:touch;}
body .fmsp-move-scroll-sm{max-height:22dvh;overflow-y:auto;-webkit-overflow-scrolling:touch;}
body .fmsp-move-row{display:flex;align-items:center;gap:12px;padding:12px 14px;cursor:pointer;border-bottom:1px solid #F2F2F7;transition:background-color .1s ease;}
body .fmsp-move-row:last-child{border-bottom:none;}
body .fmsp-move-row:hover,body .fmsp-move-row:active{background:#F5F8FF;}
body .fmsp-move-chev{font-size:18px;color:#AEAEB2;width:14px;text-align:center;flex:none;}
body .fmsp-move-ic{width:30px;height:30px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;font-size:18px;flex:none;background:#EBF5FF;color:#38BDF8;}
body .fmsp-move-ic-root{background:#EEF2FF;color:#6366F1;}
body .fmsp-move-ic-photos{background:#FFF1F2;color:#FF2D55;}
body .fmsp-move-row-title{font-size:16px;font-weight:500;color:#1C1C1E;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .fmsp-move-row-sub{font-size:11.5px;color:#8E8E93;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
body .fmsp-move-empty{padding:16px;font-size:13.5px;color:#8E8E93;text-align:center;}
body .btn.fmsp-picker-folder{justify-content:flex-start;width:100%;min-height:40px;padding:8px 12px;border-radius:10px;background:var(--fmsp-surface-low);border:1px solid var(--fmsp-border);color:var(--fmsp-text);font-weight:550;font-size:14px;}
body .btn.fmsp-picker-folder:hover{background:var(--fmsp-primary-tint);border-color:var(--fmsp-primary);}
body .fmsp-act-desktop{display:none;}
body .fmsp-menu-btn{display:inline-flex;flex:none;}
body .fmsp-drawer-close{display:inline-flex;flex:none;width:32px;height:32px;font-size:15px;}
body .fmsp-drawer-backdrop{position:fixed;inset:0;width:100%;height:100%;min-height:100%;padding:0;margin:0;border-radius:0;background:rgba(15,23,42,.38);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);z-index:55;border:none;cursor:pointer;}
@media (max-width:639px){body .fmsp-action-more{width:44px;height:44px;}body .fmsp-viewer-head{flex-direction:column;align-items:stretch;}body .fmsp-viewer-head-acts{justify-content:flex-start;}}
@media (min-width:640px){body .sheet-wrap{align-items:center;justify-content:center;padding:20px;}body .sheet,body .fmsp-sheet{max-width:540px;max-height:84dvh;border-radius:18px;border-bottom:1px solid var(--fmsp-border);padding:20px 22px;box-shadow:0 24px 60px rgba(0,0,0,0.22);}body .fmsp-move-sheet-inner{margin:-20px -22px;padding:18px 20px 22px;border-radius:18px;}body .fmsp-win-grid{grid-template-columns:repeat(3,minmax(0,1fr));}}
@media (max-width:1023px){html,body,body #spid3r-root,body .page{background:#FFFFFF !important;}body .page{padding-bottom:calc(104px + env(safe-area-inset-bottom)) !important;}body .fmsp-explorer{background:#FFFFFF;border:none;box-shadow:none;padding:4px 2px 12px;border-radius:0;}body .fmsp-statusbar{display:none;}body .fmsp-sidebar{position:fixed;top:0;left:0;bottom:0;width:min(82vw,304px);max-width:304px;z-index:60;background:#F5F5F7;border:none;border-right:1px solid var(--fmsp-border);border-radius:0 18px 18px 0;padding:calc(14px + env(safe-area-inset-top)) 14px calc(22px + env(safe-area-inset-bottom));overflow-y:auto;-webkit-overflow-scrolling:touch;box-shadow:6px 0 32px rgba(0,0,0,.22);transform:translateX(-106%);visibility:hidden;pointer-events:none;transition:transform .22s cubic-bezier(.22,1,.36,1),visibility .22s;}body .fmsp-sidebar.fmsp-sidebar-open{transform:translateX(0);visibility:visible;pointer-events:auto;}body .fmsp-brand-bar{padding:2px 2px 10px;border-bottom:1px solid var(--fmsp-border);margin-bottom:4px;}body .fmsp-side-head{display:block;padding:8px 8px 4px;}body .fmsp-side-group{flex-direction:column;gap:2px;overflow:visible;}body .fmsp-place-row{padding:9px 10px;border-radius:10px;gap:10px;}body .fmsp-place-label{font-size:14px;}body .fmsp-exp-top{flex-direction:column;align-items:stretch;gap:8px;}body .fmsp-exp-title{font-size:18px;line-height:24px;}body .navbar-title{font-size:20px;line-height:26px;}body .field,body .fmsp-search .field{font-size:16px;}body .fmsp-toolbar{justify-content:flex-start;}body .btn.fmsp-pill{padding:4px 8px;font-size:11.5px;}}
@media (min-width:1024px){body .fmsp-doc-header,body .fmsp-mobile-search-wrap{display:none !important;}body .fmsp-desktop-only{display:flex !important;}body .page{max-width:1380px;padding:16px 20px calc(92px + env(safe-area-inset-bottom));}body .sheet,body .fmsp-sheet{max-width:580px;max-height:82dvh;}body .fab,body .fmsp-fab,body .fmsp-menu-btn,body .fmsp-drawer-close,body .fmsp-drawer-backdrop{display:none;}body .fmsp-act-desktop{display:inline-flex;}body .fmsp-workspace{display:grid;grid-template-columns:260px minmax(0,1fr);gap:16px;align-items:start;}body .fmsp-sidebar{position:sticky;top:0;min-height:calc(100vh - 110px);padding:12px 10px;}body .fmsp-explorer{min-height:calc(100vh - 110px);padding:18px 20px;gap:12px;}body .fmsp-exp-title{font-size:22px;line-height:28px;}body .fmsp-win-grid{grid-template-columns:repeat(auto-fill,minmax(138px,1fr));gap:14px;}body .fmsp-tile-thumb,body .fmsp-vid-wrap-tile,body .fmsp-doc-thumb,body .fmsp-thumb-card-lg{width:100%;height:96px;border-radius:12px;}body .fmsp-doc-lines{font-size:8.5px;-webkit-line-clamp:7;}body .fmsp-details-head{display:grid;grid-template-columns:minmax(0,1fr) 116px 96px 146px 228px;gap:12px;align-items:center;padding:4px 10px 8px;border-bottom:1px solid var(--fmsp-border);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--fmsp-text-subtle);flex:0 0 auto;}body .fmsp-win-row{display:grid;grid-template-columns:minmax(0,1fr) 116px 96px 146px 228px;gap:12px;align-items:center;}body .fmsp-win-col{display:block;}body .fmsp-win-col-size{text-align:right;}body .fmsp-win-col-acts{justify-content:flex-end;}body .fmsp-win-sub-mobile{display:none;}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important;}}";
}

public fn css_text() -> string {
    return skin_styles();
}

fn inject_skin() {
    let css = skin_styles();
    let script = r"(function(){var id='fmsp-shared-skin';var style=document.getElementById(id);if(!style){style=document.createElement('style');style.id=id;}style.textContent=`" + css + r"`;document.head.appendChild(style);})();";
    Bridge.eval(script);
}

/// Apply Documents by Readdle tokens and install the shared stylesheet at the end of <head>.
public fn apply() {
    Theme.custom({
        "mode": "light",
        "primary": "#007AFF",
        "on_primary": "#FFFFFF",
        "secondary": "#2F80ED",
        "accent": "#007AFF",
        "danger": "#FF3B30",
        "success": "#28A745",
        "bg": "#F2F2F7",
        "surface": "#FFFFFF",
        "surface2": "#F8F8FA",
        "text": "#1C1C1E",
        "text2": "#6E6E73",
        "border": "#E5E5EA",
        "nav_bg": "#FFFFFF",
        "radius": "14",
        "radius_sm": "10",
        "font": "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
        "mono": "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace"
    });
    inject_skin();
}
