window.__ModuleLoader__.load({
  id: 'dsh-evolution',
  factory: (require) => {
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React
    const API = '/dsh-evolution/api'

    /* Developer mode off hides the evolution settings row. The Host flag is
       mirrored on <html>; an absent attribute is companion mode. */
    function developerModeOff() {
      return false
    }

    function useDeveloperModeOff() {
      const [off, setOff] = useState(developerModeOff())
      useEffect(() => {
        if (typeof document === 'undefined' || !document.documentElement) return undefined
        if (typeof MutationObserver === 'undefined') return undefined
        const read = () => setOff(developerModeOff())
        const observer = new MutationObserver(read)
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-diva-developer-mode'] })
        read()
        return () => observer.disconnect()
      }, [])
      return off
    }

    async function request(path, body, signal) {
      const res = await fetch(`${API}${path}`, body === undefined ? { signal } : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.ok === false) {
        const error = new Error([data.error, data.hint].filter(Boolean).join('：') || `HTTP ${res.status}`)
        error.code = data.code
        throw error
      }
      return data
    }

    // Skill candidates are staged by the owner and promoted only from its panel;
    // this is the same-origin, session-authenticated review API.
    const HARNESS_API = '/dsh-continual-harness/api'

    async function harnessRequest(path, body, signal) {
      const res = await fetch(`${HARNESS_API}${path}`, body === undefined ? { signal } : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.ok === false) {
        const error = new Error([data.error, data.hint].filter(Boolean).join('：') || `HTTP ${res.status}`)
        error.code = data.code
        throw error
      }
      return data
    }

    const KINDS = ['prompt', 'memory', 'skill', 'subagent']
    const TABS = [
      ['overview', '概览'],
      // 白日梦 is the capability side: continual-harness's auto-refine gate, its refinements and the
      // skills it published. The retired window engine only shows up as an archive count.
      ['daydream', '白日梦'],
      // AutoDream is the persona side: it only ever proposes IDENTITY / RELATIONSHIP / DREAM / DARK
      // edits and never touches capability. Two chains, two tabs — merging them read as one chain.
      ['dream', '黑日梦'],
      // One 审批 tab for every owner (harness skills / laputa personas / memory pins). The older
      // approval-only tab was a strict subset of this board, so it was deleted instead of kept.
      ['approvals', '审批'],
      ['entries', '条目'],
      ['benchmark', '基准'],
      ['settings', '设置'],
    ]

    const EVO_CSS = `
      .evolution-panel{--evo-line:var(--dsw-alias-border-l2,rgba(127,127,127,.24));--evo-line-strong:var(--dsw-alias-border-l3,rgba(127,127,127,.4));--evo-brand:var(--dsw-alias-brand-primary,#2f6fed);--evo-ok:var(--dsw-alias-state-success-primary,#1a7f4b);--evo-warn:var(--dsw-alias-state-warn-primary,#a86a00);--evo-bad:var(--dsw-alias-state-error-primary,#c43b3b);--evo-fg:var(--dsw-alias-label-primary,#1f2329);--evo-fg2:var(--dsw-alias-label-secondary,rgba(0,0,0,.64));--evo-fg3:var(--dsw-alias-label-tertiary,rgba(0,0,0,.46));--evo-bg:var(--dsw-alias-bg-base,#fff);--evo-bg1:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));--evo-bg2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));height:100%;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;background:var(--evo-bg);color:var(--evo-fg);font:13.5px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
      .evolution-panel *{box-sizing:border-box}
      .evolution-panel h1,.evolution-panel h2,.evolution-panel h3,.evolution-panel p{margin:0}
      .evolution-panel a{color:var(--evo-brand)}
      .evo-head{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:18px;padding:15px 22px 13px;border-bottom:1px solid var(--evo-line);background:linear-gradient(135deg,color-mix(in srgb,var(--evo-brand) 10%,transparent),color-mix(in srgb,var(--evo-brand) 5%,transparent) 58%,transparent)}
      .evo-head-main{min-width:0}
      .evo-kicker{margin:0 0 2px;font-size:10.5px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--evo-fg3)}
      .evo-head h1{font-size:19px;font-weight:660;letter-spacing:.01em}
      .evo-sub{margin-top:3px;font-size:12px;color:var(--evo-fg2);max-width:660px}
      .evo-head-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px 12px;padding-top:2px}
      .evo-dots{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px 12px;max-width:100%}
      .evo-dot{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--evo-fg2);white-space:nowrap}
      .evo-dot::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--evo-fg3);box-shadow:0 0 0 3px rgba(127,127,127,.12);flex:none}
      .evo-dot.ok::before{background:var(--evo-ok);box-shadow:0 0 0 3px rgba(26,127,75,.16)}
      .evo-dot.warn::before{background:var(--evo-warn);box-shadow:0 0 0 3px rgba(168,106,0,.16)}
      .evo-dot.bad::before{background:var(--evo-bad);box-shadow:0 0 0 3px rgba(196,59,59,.16)}
      .evo-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;border:1px solid var(--evo-line-strong);font-size:11px;line-height:1.6;color:var(--evo-fg2);background:rgba(127,127,127,.06);white-space:nowrap}
      .evo-chip.ok{color:var(--evo-ok);border-color:rgba(26,127,75,.35);background:rgba(26,127,75,.1)}
      .evo-chip.warn{color:var(--evo-warn);border-color:rgba(168,106,0,.35);background:rgba(168,106,0,.1)}
      .evo-chip.bad{color:var(--evo-bad);border-color:rgba(196,59,59,.35);background:rgba(196,59,59,.1)}
      .evolution-panel button.evo-chip{appearance:none;font:inherit;font-size:11px;cursor:pointer}
      .evo-alerts{flex:none;display:flex;flex-direction:column;gap:6px;padding:8px 22px 0}
      .evo-alerts:empty{display:none;padding:0}
      .evo-alert{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:8px 11px;border-radius:9px;border:1px solid var(--evo-line-strong);background:var(--evo-bg2);font-size:12px;color:var(--evo-fg2)}
      .evo-alert.block{flex-direction:column;align-items:stretch;gap:6px}
      .evo-alert.danger{border-color:rgba(196,59,59,.35);background:rgba(196,59,59,.08);color:var(--evo-bad)}
      .evo-alert.warn{border-color:rgba(168,106,0,.35);background:rgba(168,106,0,.08);color:var(--evo-warn)}
      .evo-tabs{flex:none;display:flex;gap:2px;padding:0 14px;margin-top:8px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;border-bottom:1px solid var(--evo-line);background:var(--evo-bg1)}
      .evo-tabs::-webkit-scrollbar{display:none}
      .evo-tab{flex:none;appearance:none;background:none;border:0;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;margin:0;padding:9px 12px 7px;font:inherit;font-size:12.5px;font-weight:500;color:var(--evo-fg2);cursor:pointer;transition:background .15s,color .15s,border-color .15s}
      .evo-tab:hover{background:rgba(127,127,127,.08);color:var(--evo-fg)}
      .evo-tab.on{color:var(--evo-brand);border-bottom-color:var(--evo-brand);font-weight:650}
      .evo-tab:focus-visible{outline:2px solid var(--evo-brand);outline-offset:-2px}
      .evo-body{flex:1;min-height:0;overflow:auto;padding:14px 20px 26px;scrollbar-gutter:stable}
      .evo-stack{display:flex;flex-direction:column;gap:13px;width:100%;max-width:1060px;margin:0 auto;outline:0}
      .evo-card{margin:0;padding:13px 15px 15px;border:1px solid var(--evo-line);border-radius:12px;background:var(--evo-bg1);box-shadow:0 1px 2px rgba(16,24,40,.04);min-width:0}
      .evo-card-title{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:14px;font-weight:660;margin-bottom:6px}
      .evo-card-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
      .evo-card-body{display:flex;flex-direction:column;gap:8px;min-width:0}
      .evo-card-body>p{font-size:12px;color:var(--evo-fg2);word-break:break-word}
      .evo-card-body>.evo-btn,.evo-card-body>.evo-linkbtn{align-self:flex-start}
      .evo-card-subtitle{font-size:12.5px;font-weight:650}
      .evo-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:9px 12px}
      .evo-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:9px 12px}
      .evo-metric{font-size:22px;font-weight:650;line-height:1.15;letter-spacing:-.01em;font-variant-numeric:tabular-nums;word-break:break-word}
      .evo-metric-label{display:block;margin-top:2px;font-size:11px;font-weight:400;letter-spacing:0;color:var(--evo-fg3)}
      .evo-field{display:flex;flex-direction:column;gap:4px;margin:0;font-size:11.5px;color:var(--evo-fg3);min-width:140px;flex:1 1 160px}
      .evo-field>span{font-size:11.5px;color:var(--evo-fg3)}
      .evo-field>input,.evo-field>select,.evo-field>textarea{width:100%}
      .evo-field>.evo-btn{align-self:flex-start}
      .evo-check{display:inline-flex;align-items:flex-start;gap:7px;margin:2px 0;font-size:12.5px;color:var(--evo-fg);cursor:pointer}
      .evo-check input{width:15px;height:15px;margin:2px 0 0;accent-color:var(--evo-brand);flex:none}
      .evolution-panel input[type=text],.evolution-panel input[type=number],.evolution-panel input:not([type]),.evolution-panel select,.evolution-panel textarea{font:inherit;font-size:12.5px;color:var(--evo-fg);background:var(--evo-bg);border:1px solid var(--evo-line-strong);border-radius:8px;padding:5px 9px;height:31px;outline:none;transition:border-color .15s,box-shadow .15s}
      .evolution-panel textarea{height:auto;min-height:76px;padding:8px 10px;resize:vertical;line-height:1.55}
      .evolution-panel input[type=checkbox]{accent-color:var(--evo-brand)}
      .evolution-panel input[type=text]:focus,.evolution-panel input[type=number]:focus,.evolution-panel input:not([type]):focus,.evolution-panel select:focus,.evolution-panel textarea:focus{border-color:var(--evo-brand);box-shadow:0 0 0 3px color-mix(in srgb,var(--evo-brand) 16%,transparent)}
      .evolution-panel input:disabled,.evolution-panel select:disabled,.evolution-panel textarea:disabled{opacity:.55;cursor:not-allowed}
      .evo-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:31px;margin:0;padding:0 12px;border-radius:8px;border:1px solid var(--evo-line-strong);background:var(--evo-bg);color:var(--evo-fg);font:inherit;font-size:12px;font-weight:550;white-space:nowrap;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
      .evo-btn:hover:not(:disabled){background:var(--evo-bg2);border-color:var(--evo-fg3)}
      .evo-btn:focus-visible{outline:2px solid var(--evo-brand);outline-offset:1px}
      .evo-btn:disabled{opacity:.45;cursor:not-allowed}
      .evo-btn-primary{background:var(--evo-brand);border-color:var(--evo-brand);color:var(--evo-bg)}
      .evo-btn-primary:hover:not(:disabled){background:var(--evo-brand);border-color:var(--evo-brand);filter:brightness(1.07)}
      .evo-btn-danger{color:var(--evo-bad);border-color:rgba(196,59,59,.42);background:rgba(196,59,59,.07)}
      .evo-btn-danger:hover:not(:disabled){background:rgba(196,59,59,.14);border-color:var(--evo-bad)}
      .evo-btn-quiet{border-style:dashed;color:var(--evo-fg2)}
      .evo-linkbtn{appearance:none;display:inline-flex;align-items:center;gap:4px;margin:0;padding:2px 5px;border:0;border-radius:6px;background:transparent;color:var(--evo-brand);font:inherit;font-size:12px;cursor:pointer}
      .evo-linkbtn:hover:not(:disabled){background:rgba(127,127,127,.1);text-decoration:underline}
      .evo-linkbtn:focus-visible{outline:2px solid var(--evo-brand);outline-offset:1px}
      .evo-linkbtn.danger{color:var(--evo-bad)}
      .evo-linkbtn:disabled{opacity:.45;cursor:not-allowed}
      .evo-row{display:flex;flex-wrap:wrap;align-items:center;gap:7px;min-width:0}
      .evo-row.between{justify-content:space-between;row-gap:6px}
      .evo-rec{padding:11px 12px;border:1px solid var(--evo-line);border-radius:10px;background:var(--evo-bg);display:flex;flex-direction:column;gap:5px;min-width:0}
      .evo-list{display:flex;flex-direction:column;gap:8px}
      .evo-rec strong{font-size:13px;font-weight:620;word-break:break-word}
      .evo-rec p{font-size:12.5px;color:var(--evo-fg2);white-space:pre-wrap;word-break:break-word}
      .evo-text{margin:0;font-size:12.5px;color:var(--evo-fg2);white-space:pre-wrap;word-break:break-word}
      .evo-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:11px;color:var(--evo-fg3);word-break:break-word}
      .evo-mono{font:11.5px/17px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--evo-fg3);word-break:break-all}
      .evo-col{display:flex;flex-direction:column;gap:3px}
      .evo-pre{margin:0;padding:9px 11px;max-height:280px;overflow:auto;border:1px solid var(--evo-line);border-radius:9px;background:var(--evo-bg2);color:var(--evo-fg);font:11.5px/17px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
      .evo-hint{font-size:11.5px;color:var(--evo-fg3);word-break:break-word}
      .evo-empty{padding:14px;text-align:center;font-size:12px;color:var(--evo-fg3);border:1px dashed var(--evo-line-strong);border-radius:10px}
      .evo-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
      .evo-table{width:100%;border-collapse:collapse;font-size:12px}
      .evo-table th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--evo-line);color:var(--evo-fg3);font-weight:500;white-space:nowrap}
      .evo-table td{padding:6px 8px;border-bottom:1px solid var(--evo-line);vertical-align:top;word-break:break-word}
      .evo-table tr:last-child td{border-bottom:0}
      .evo-table tbody tr.clickable{cursor:pointer}
      .evo-table tbody tr.clickable:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .evo-table tbody tr.on{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .evo-bar{display:flex;height:6px;flex:1 1 80px;min-width:60px;max-width:100%;border-radius:999px;background:rgba(127,127,127,.18);overflow:hidden}
      .evo-bar-fill{height:100%;border-radius:999px;background:var(--evo-brand);transition:width .3s ease}
      .evo-bar-label{flex:0 1 110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;color:var(--evo-fg3)}
      .evo-bar-count{min-width:28px;text-align:right;font-size:11.5px;color:var(--evo-fg3);font-variant-numeric:tabular-nums}
      .evo-toast{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:60;display:flex;align-items:center;gap:8px;max-width:min(560px,92vw);padding:9px 14px;border-radius:10px;border:1px solid var(--evo-line-strong);background:var(--evo-bg);color:var(--evo-fg);font-size:12.5px;box-shadow:0 8px 28px rgba(16,24,40,.18);animation:evo-in .18s ease}
      .evo-toast::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--evo-ok);flex:none}
      .evo-toast.danger::before{background:var(--evo-bad);box-shadow:0 0 0 3px rgba(196,59,59,.16)}
      .evo-toast-text{flex:1 1 auto;min-width:0;word-break:break-word}
      @keyframes evo-in{from{opacity:0;transform:translate(-50%,-6px)}to{opacity:1;transform:translate(-50%,0)}}
      @media(max-width:760px){.evo-head{flex-direction:column;gap:8px;padding:13px 14px 11px}.evo-head-actions{justify-content:flex-start}.evo-dots{max-width:100%;justify-content:flex-start}.evo-alerts{padding:7px 14px 0}.evo-tabs{padding:0 8px;margin-top:7px}.evo-body{padding:11px 12px 20px}.evo-grid,.evo-metrics{grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}.evo-card-body>.evo-row>.evo-field{flex:1 1 100%}.evo-btn{height:30px;padding:0 10px}.evo-bar-label{flex:1 1 90px}}
      @media(prefers-reduced-motion:reduce){.evolution-panel *{transition:none!important;animation:none!important}}
    `

    const ROW_CSS = `
      .evo-settings-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
      .evo-settings-main{min-width:0}
      .evo-settings-title{font-size:14px;line-height:20px}
      .evo-settings-desc{margin-top:4px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
      .evo-settings-right{display:flex;align-items:center;flex-wrap:wrap;justify-content:flex-end;gap:10px}
      .evo-settings-chip{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);font-size:11px;line-height:1.7;color:var(--dsw-alias-label-secondary);background:rgba(127,127,127,.06);white-space:nowrap}
      .evo-settings-chip.ok{color:var(--dsw-alias-state-success-primary,#1a7f4b);border-color:rgba(26,127,75,.35);background:rgba(26,127,75,.1)}
      .evo-settings-chip.warn{color:var(--dsw-alias-state-warn-primary,#a86a00);border-color:rgba(168,106,0,.35);background:rgba(168,106,0,.1)}
      .evo-settings-chip.bad{color:var(--dsw-alias-state-error-primary,#c43b3b);border-color:rgba(196,59,59,.35);background:rgba(196,59,59,.1)}
      .evo-settings-error{margin-top:5px;color:var(--dsw-alias-state-error-primary,#c43b3b);font-size:11.5px;word-break:break-word}
      .evo-settings-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
      @media(max-width:760px){.evo-settings-row{flex-direction:column;align-items:flex-start;gap:10px}.evo-settings-right{justify-content:flex-start}}
    `

    function button(label, onClick, options = {}) {
      const kind = options.kind || ''
      const base = kind === 'link' ? 'evo-linkbtn' : 'evo-btn'
      const className = [base, kind === 'primary' && 'evo-btn-primary', kind === 'danger' && 'evo-btn-danger', kind === 'quiet' && 'evo-btn-quiet', options.className].filter(Boolean).join(' ')
      return h('button', { type: 'button', onClick, disabled: options.disabled, className, style: options.style }, label)
    }

    function fmtTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN', { hour12: false })
    }

    function fmtBytes(value) {
      const bytes = Number(value)
      if (!Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`
      return `${Math.round(bytes / 1024 / 102.4) / 10} MB`
    }

    function shortId(value, size = 8) {
      const text = String(value ?? '')
      return text.length > size ? text.slice(0, size) : text
    }

    function kindLabel(kind) {
      return ({ prompt: '提示', memory: '记忆', skill: '技能', subagent: '子代理' })[kind] ?? kind ?? '未知'
    }

    function fileLabel(key) {
      return ({ state: '状态', history: '精炼', reviews: '复审', log: '日志', usage: '用量' })[key] ?? key
    }

    function outcomeTone(outcome) {
      return outcome === 'approved' ? 'ok' : outcome === 'declined' || outcome === 'failed' ? 'bad' : 'warn'
    }

    function runTone(status) {
      return status === 'ACCEPTED' ? 'ok' : status === 'REJECTED' ? 'bad' : 'warn'
    }

    function clone(value) {
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    }

    function readPath(object, path) {
      let node = object
      for (const key of path) {
        if (node === null || typeof node !== 'object') return undefined
        node = node[key]
      }
      return node
    }

    function writePath(object, path, value) {
      if (path.length === 0) return value
      const [head, ...rest] = path
      const base = object !== null && typeof object === 'object' && !Array.isArray(object) ? object : {}
      return { ...base, [head]: writePath(base[head], rest, value) }
    }

    function diffPatch(base, next) {
      const patch = {}
      const keys = new Set([...Object.keys(base ?? {}), ...Object.keys(next ?? {})])
      for (const key of keys) {
        const before = base?.[key]
        const after = next?.[key]
        if (after !== null && typeof after === 'object' && !Array.isArray(after)) {
          const child = diffPatch(before !== null && typeof before === 'object' && !Array.isArray(before) ? before : {}, after)
          if (Object.keys(child).length) patch[key] = child
        } else if (JSON.stringify(before) !== JSON.stringify(after)) {
          patch[key] = after
        }
      }
      return patch
    }

    async function copyText(value, notify, label = '已复制') {
      try {
        if (!navigator?.clipboard?.writeText) throw new Error('剪贴板不可用')
        await navigator.clipboard.writeText(String(value ?? ''))
        notify('ok', label)
      } catch (failure) {
        notify('error', `复制失败：${failure.message}`)
      }
    }

    function Badge({ children, kind }) {
      const tone = kind === 'warn' ? 'warn' : kind === 'error' ? 'bad' : kind === 'ok' ? 'ok' : ''
      return h('span', { className: tone ? `evo-chip ${tone}` : 'evo-chip' }, children)
    }

    function Card({ title, actions, children }) {
      return h('section', { className: 'evo-card' },
        title || actions ? h('div', { className: 'evo-card-title' },
          title ? h('span', null, title) : h('span'),
          actions ? h('div', { className: 'evo-card-actions' }, actions) : null) : null,
        h('div', { className: 'evo-card-body' }, children))
    }

    function Field({ label, children }) {
      return h('label', { className: 'evo-field' }, h('span', null, label), children)
    }

    function Empty({ children }) {
      return h('div', { className: 'evo-empty' }, children)
    }

    function Failure({ error, onRetry }) {
      if (!error) return null
      return h('div', { className: 'evo-alert danger', role: 'alert' },
        h('span', null, error),
        onRetry ? button('重试', onRetry, { kind: 'quiet' }) : null)
    }

    function Toast({ toast, onClose }) {
      useEffect(() => {
        if (!toast) return undefined
        const timer = setTimeout(onClose, 4000)
        return () => clearTimeout(timer)
      }, [toast, onClose])
      if (!toast) return null
      return h('div', {
        className: toast.kind === 'error' ? 'evo-toast danger' : 'evo-toast',
        role: toast.kind === 'error' ? 'alert' : 'status',
      },
        h('span', { className: 'evo-toast-text' }, toast.text),
        h('button', { type: 'button', className: 'evo-linkbtn', onClick: onClose, 'aria-label': '关闭提示' }, '关闭'))
    }

    function KindBars({ counts }) {
      const rows = KINDS.map(kind => [kindLabel(kind), counts?.[kind] ?? 0])
      const max = Math.max(1, ...rows.map(row => row[1]))
      return h(Card, { title: '条目分布' },
        rows.map(([label, count]) => h('div', { key: label, className: 'evo-row' },
          h('span', { className: 'evo-bar-label' }, label),
          h('div', { className: 'evo-bar' }, h('div', { className: 'evo-bar-fill', style: { width: `${(count / max) * 100}%` } })),
          h('span', { className: 'evo-bar-count' }, count))))
    }

    function HistoryList({ items }) {
      if (!items?.length) return h(Empty, null, '暂无精炼记录')
      return h('div', { className: 'evo-list' }, items.map((record, index) => h('div', {
        key: record.id || `${record.committedAt}-${index}`,
        className: 'evo-rec',
      },
        h('div', { className: 'evo-row between' },
          h('strong', null, record.summary || record.id || '未命名精炼'),
          h('span', { className: 'evo-meta' }, fmtTime(record.committedAt))),
        h('div', { className: 'evo-meta' },
          h(Badge, { kind: 'ok' }, record.scope === 'global' ? '全局' : '会话'),
          record.rollbackOf ? h(Badge, { kind: 'warn' }, `回滚 ${shortId(record.rollbackOf)}`) : null,
          record.id ? h('span', { className: 'evo-mono' }, record.id) : null),
        (record.edits ?? []).length ? h('div', { className: 'evo-meta' }, record.edits.map((edit, editIndex) => h(Badge, {
          key: `${edit.kind}:${edit.id}:${editIndex}`,
          kind: edit.applied ? 'ok' : 'bad',
        }, `${edit.action} ${edit.kind}/${edit.id}`))) : null,
        (record.edits ?? []).filter(edit => edit.error).map((edit, editIndex) => h('p', {
          key: `error-${editIndex}`,
          className: 'evo-hint',
        }, `${edit.id}：${edit.error}`)))))
    }

    function ReviewsList({ items }) {
      if (!items?.length) return h(Empty, null, '暂无复审记录')
      return h('div', { className: 'evo-list' }, items.map((record, index) => h('div', {
        key: `${record.timestamp}-${index}`,
        className: 'evo-rec',
      },
        h('div', { className: 'evo-row between' },
          h('strong', null, `复审 · ${record.trigger ?? 'manual'}`),
          h(Badge, { kind: outcomeTone(record.outcome) }, record.outcome ?? 'unknown')),
        h('div', { className: 'evo-meta' },
          h('span', null, fmtTime(record.timestamp)),
          record.sessionId ? h('span', { className: 'evo-mono' }, shortId(record.sessionId)) : null,
          record.turnsSinceLastReview !== undefined ? h('span', null, `${record.turnsSinceLastReview} 轮`) : null,
          record.refinementId ? h('span', { className: 'evo-mono' }, shortId(record.refinementId)) : null),
        record.rationale ? h('p', { className: 'evo-text' }, record.rationale) : null,
        (record.rejectedEdits ?? []).map((edit, editIndex) => h('p', {
          key: `rejected-${editIndex}`,
          className: 'evo-hint',
        }, `${edit.kind}/${edit.id}：${edit.error}`)))))
    }

    function OverviewTab({ refreshKey, refreshStatus }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const load = useCallback(async signal => {
        setError('')
        try {
          const result = await request('/overview', undefined, signal)
          if (!signal?.aborted) setData(result.snapshot)
        } catch (failure) {
          if (!signal?.aborted) setError(failure.message)
        }
      }, [])
      useEffect(() => {
        const controller = new AbortController()
        void load(controller.signal)
        return () => controller.abort()
      }, [load, refreshKey])
      const snapshot = data
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: () => { void load() } }),
        !snapshot && !error ? h('p', { className: 'evo-hint' }, '正在读取进化状态…') : null,
        snapshot && snapshot.installed === false ? h('div', { className: 'evo-alert warn block', role: 'status' },
          h('strong', null, '未找到 continual-harness'),
          h('span', null, '运行 npm run setup:components，然后 npm run setup:continual-harness 并重启面板。'),
          h('div', { className: 'evo-row' }, button('重新检查', () => { void refreshStatus() }))) : null,
        snapshot && snapshot.installed && snapshot.active === false ? h('div', { className: 'evo-alert warn block', role: 'status' },
          h('strong', null, 'continual-harness 已安装但未启用'),
          h('span', null, '在侧边栏「插件」页启用该全局插件，或检查 profile 的 cordis.patch.yml。')) : null,
        snapshot?.stateError ? h('div', { className: 'evo-alert danger block', role: 'alert' },
          h('strong', null, '读取进化状态失败'),
          h('span', null, snapshot.stateError)) : null,
        snapshot ? h('div', { className: 'evo-metrics' },
          h(Card, { title: '经验条目' }, h('div', { className: 'evo-metric' }, snapshot.total ?? 0, h('span', { className: 'evo-metric-label' }, '条（四类合计）'))),
          h(Card, { title: '固定条目' }, h('div', { className: 'evo-metric' }, snapshot.pinned ?? 0, h('span', { className: 'evo-metric-label' }, `归档 ${snapshot.archived ?? 0} 条`))),
          h(Card, { title: '精炼记录' }, h('div', { className: 'evo-metric' }, snapshot.historyTotal ?? 0, h('span', { className: 'evo-metric-label' }, '次全局提交'))),
          h(Card, { title: '会话' }, h('div', { className: 'evo-metric' }, snapshot.sessions?.count ?? 0, h('span', { className: 'evo-metric-label' }, '个会话级 store')))) : null,
        snapshot ? h('div', { className: 'evo-grid' },
          h(KindBars, { counts: snapshot.byKind }),
          h(Card, { title: '基准' },
            h('div', { className: 'evo-metrics' },
              h('div', null, h('div', { className: 'evo-metric' }, snapshot.benchmark?.cases ?? 0, h('span', { className: 'evo-metric-label' }, '个用例'))),
              h('div', null, h('div', { className: 'evo-metric' }, snapshot.benchmark?.runs ?? 0, h('span', { className: 'evo-metric-label' }, '次运行')))),
            snapshot.benchmark?.casesError ? h('p', { className: 'evo-hint' }, snapshot.benchmark.casesError) : null,
            h('p', { className: 'evo-hint' }, `冻结用例 ${snapshot.benchmark?.frozen ?? 0} 个；通过 harness_benchmark 工具发起 A/B 验证。`))) : null,
        snapshot ? h(Card, { title: '数据与配置' },
          h('div', { className: 'evo-hint evo-col' },
            h('span', null, `数据根目录：${snapshot.harnessRoot}`),
            h('span', null, `技能目录：${snapshot.skillsDir}`),
            snapshot.documentPath ? h('span', null, `配置写入：${snapshot.documentPath}`) : null),
          h('div', { className: 'evo-meta' },
            Object.entries(snapshot.files ?? {}).filter(([, info]) => info).map(([key, info]) => h(Badge, { key }, `${fileLabel(key)} ${fmtBytes(info.bytes)}`)),
            snapshot.lastActivity ? h(Badge, null, `最近 ${fmtTime(snapshot.lastActivity)}`) : null),
          h('p', { className: 'evo-hint' }, '精炼由 continual-harness 在会话内完成，候选进审批面板；技能验证通过后启用；人格提案在「人格」面板批准。历史版本恢复也需要生成候选并重新验证。')) : null,
        snapshot ? h('div', { className: 'evo-grid' },
          h(Card, { title: '最近精炼' }, h(HistoryList, { items: snapshot.recentHistory })),
          h(Card, { title: '最近复审' }, h(ReviewsList, { items: snapshot.recentReviews }))) : null)
    }

    function EntriesTab({ refreshKey, notify }) {
      const [kind, setKind] = useState('')
      const [q, setQ] = useState('')
      const [items, setItems] = useState(null)
      const [error, setError] = useState('')
      const [expanded, setExpanded] = useState('')
      const [detail, setDetail] = useState(null)
      const [detailError, setDetailError] = useState('')
      const [reload, setReload] = useState(0)
      const [historyItems, setHistoryItems] = useState(null)
      const [historyError, setHistoryError] = useState('')
      const load = useCallback(async signal => {
        setError('')
        try {
          const params = new URLSearchParams()
          if (kind) params.set('kind', kind)
          if (q.trim()) params.set('q', q.trim())
          const result = await request(`/entries${params.size ? `?${params}` : ''}`, undefined, signal)
          if (!signal?.aborted) setItems(result.items ?? [])
        } catch (failure) {
          if (!signal?.aborted) setError(failure.message)
        }
      }, [kind, q])
      useEffect(() => {
        const controller = new AbortController()
        void load(controller.signal)
        return () => controller.abort()
      }, [load, refreshKey, reload])
      const loadHistory = useCallback(async signal => {
        setHistoryError('')
        try {
          const result = await request('/history?limit=20', undefined, signal)
          if (!signal?.aborted) setHistoryItems(result.items ?? [])
        } catch (failure) {
          if (!signal?.aborted) setHistoryError(failure.message)
        }
      }, [])
      useEffect(() => {
        const controller = new AbortController()
        void loadHistory(controller.signal)
        return () => controller.abort()
      }, [loadHistory, refreshKey, reload])
      const toggle = useCallback(async item => {
        const key = `${item.kind}:${item.id}`
        if (expanded === key) {
          setExpanded('')
          setDetail(null)
          setDetailError('')
          return
        }
        setExpanded(key)
        setDetail(null)
        setDetailError('')
        try {
          const result = await request(`/entry?kind=${encodeURIComponent(item.kind)}&id=${encodeURIComponent(item.id)}`)
          setDetail(result.entry)
        } catch (failure) {
          setDetailError(failure.message)
        }
      }, [expanded])
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: () => setReload(value => value + 1) }),
        h(Card, { title: '筛选', actions: button('刷新', () => setReload(value => value + 1), { kind: 'quiet' }) },
          h('div', { className: 'evo-row' },
            h(Field, { label: '类型' }, h('select', { value: kind, 'aria-label': '条目类型', onChange: event => setKind(event.target.value) },
              h('option', { value: '' }, '全部'),
              KINDS.map(item => h('option', { key: item, value: item }, kindLabel(item))))),
            h(Field, { label: '搜索' }, h('input', { value: q, placeholder: 'id / 标题 / 内容', 'aria-label': '搜索条目', onChange: event => setQ(event.target.value) })),
            h('span', { className: 'evo-hint' }, items ? `共 ${items.length} 条` : '读取中…'))),
        !items && !error ? h('p', { className: 'evo-hint' }, '正在读取经验条目…') : null,
        items && items.length === 0 ? h(Empty, null, '还没有经验条目。模型调用 harness_refine 后会出现在这里。') : null,
        items?.length ? h('div', { className: 'evo-list' }, items.map(item => {
          const key = `${item.kind}:${item.id}`
          const open = expanded === key
          return h('div', { key, className: 'evo-rec' },
            h('div', { className: 'evo-row between' },
              h('strong', null, item.title || item.id),
              h('div', { className: 'evo-row' },
                button(open ? '收起' : '查看内容', () => { void toggle(item) }, { kind: 'link' }),
                button('复制 ID', () => { void copyText(item.id, notify) }, { kind: 'link' }))),
            h('div', { className: 'evo-meta' },
              h(Badge, { kind: 'ok' }, kindLabel(item.kind)),
              h('span', { className: 'evo-mono' }, item.id),
              h('span', null, `v${item.version}`),
              h('span', null, fmtTime(item.updatedAt)),
              h('span', null, fmtBytes(item.contentBytes)),
              item.fileCount ? h('span', null, `${item.fileCount} 个附属文件`) : null,
              item.protection ? h(Badge, { kind: item.protection === 'bundled' ? 'warn' : 'ok' }, item.protection) : null,
              item.metadata?.pinned ? h(Badge, { kind: 'ok' }, '固定') : null,
              item.metadata?.lifecycleState === 'archived' ? h(Badge, { kind: 'warn' }, '已归档') : null,
              item.blastRadius ? h(Badge, null, item.blastRadius) : null),
            (item.projects ?? []).length ? h('div', { className: 'evo-meta' }, item.projects.map(project => h(Badge, { key: project }, project))) : null,
            open ? h('div', { className: 'evo-col' },
              detailError ? h('div', { className: 'evo-alert danger', role: 'alert' }, detailError) : null,
              detail ? h(React.Fragment, null,
                h('pre', { className: 'evo-pre' }, detail.content || '（空内容）'),
                detail.description ? h('p', { className: 'evo-hint' }, detail.description) : null,
                detail.files ? h('p', { className: 'evo-hint' }, `附属文件：${Object.keys(detail.files).join('、')}`) : null,
                h('div', { className: 'evo-row' },
                  button('复制内容', () => { void copyText(detail.content ?? '', notify, '已复制条目内容') }, { kind: 'quiet' })))
                : h('p', { className: 'evo-hint' }, '读取中…')) : null)
        })) : null,
        h('p', { className: 'evo-hint' }, '恢复历史技能时，请在手动精炼请求中说明目标版本；恢复内容仍需通过候选、验证与版本冲突检查。'),
        h(Card, { title: '最近提交' },
          h(Failure, { error: historyError, onRetry: () => setReload(value => value + 1) }),
          !historyItems && !historyError ? h('p', { className: 'evo-hint' }, '正在读取提交记录…') : null,
          historyItems && historyItems.length === 0 ? h(Empty, null, '还没有提交记录') : null,
          historyItems?.length ? h('div', { className: 'evo-list' }, historyItems.map((record, index) => {
            const edits = Array.isArray(record.edits) ? record.edits : []
            const applied = edits.filter(edit => edit.applied).length
            const rejected = edits.length - applied
            return h('div', { key: record.id || `${record.committedAt}-${index}`, className: 'evo-rec' },
              h('div', { className: 'evo-row between' },
                h('strong', null, record.summary || record.id || '未命名提交'),
                h('span', { className: 'evo-meta' }, fmtTime(record.committedAt))),
              h('div', { className: 'evo-meta' },
                h(Badge, { kind: 'ok' }, record.scope === 'global' ? '全局' : '会话'),
                h('span', null, `应用 ${applied} 条`),
                rejected ? h('span', null, `拒绝 ${rejected} 条`) : null))
          })) : null))
    }

    function BenchmarkTab({ refreshKey }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [reload, setReload] = useState(0)
      useEffect(() => {
        const controller = new AbortController()
        setError('')
        request('/benchmark?limit=50', undefined, controller.signal)
          .then(result => { if (!controller.signal.aborted) setData(result) })
          .catch(failure => { if (!controller.signal.aborted) setError(failure.message) })
        return () => controller.abort()
      }, [refreshKey, reload])
      const runs = data?.runs ?? []
      const count = status => runs.filter(run => run.status === status).length
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: () => setReload(value => value + 1) }),
        h(Card, { title: '基准概览', actions: button('刷新', () => setReload(value => value + 1), { kind: 'quiet' }) },
          !data && !error ? h('p', { className: 'evo-hint' }, '正在读取基准数据…') : null,
          data ? h('div', { className: 'evo-metrics' },
            h('div', null, h('div', { className: 'evo-metric' }, data.cases?.length ?? 0, h('span', { className: 'evo-metric-label' }, `个用例 · 冻结 ${(data.cases ?? []).filter(item => item.state === 'frozen').length}`))),
            h('div', null, h('div', { className: 'evo-metric' }, runs.length, h('span', { className: 'evo-metric-label' }, '次运行（最近 50）'))),
            h('div', null, h('div', { className: 'evo-metric' }, count('ACCEPTED'), h('span', { className: 'evo-metric-label' }, `通过 · 回归 ${count('REJECTED')}`))),
            h('div', null, h('div', { className: 'evo-metric' }, count('INCONCLUSIVE'), h('span', { className: 'evo-metric-label' }, '不确定')))) : null,
          data?.casesError ? h('div', { className: 'evo-alert warn block' }, data.casesError) : null,
          h('p', { className: 'evo-hint' }, '基准只做报告，不会自动回滚；运行与冻结用例通过 harness_benchmark 工具完成。')),
        data?.cases?.length ? h(Card, { title: '用例' },
          h('div', { className: 'evo-scroll' }, h('table', { className: 'evo-table' },
            h('thead', null, h('tr', null, h('th', null, 'ID'), h('th', null, '标题'), h('th', null, '状态'))),
            h('tbody', null, data.cases.map(item => h('tr', { key: item.id },
              h('td', { className: 'evo-mono' }, item.id),
              h('td', null, item.title),
              h('td', null, h(Badge, { kind: item.state === 'frozen' ? 'ok' : 'warn' }, item.state)))))))) : null,
        data?.runs?.length ? h(Card, { title: '运行记录' },
          h('div', { className: 'evo-scroll' }, h('table', { className: 'evo-table' },
            h('thead', null, h('tr', null, h('th', null, '运行'), h('th', null, '精炼'), h('th', null, '结论'), h('th', null, '参考 / 候选'), h('th', null, '时间'))),
            h('tbody', null, data.runs.map(run => h('tr', { key: run.runId },
              h('td', { className: 'evo-mono' }, shortId(run.runId, 12)),
              h('td', { className: 'evo-mono' }, run.refinementId ? shortId(run.refinementId, 12) : '—'),
              h('td', null, h(Badge, { kind: runTone(run.status) }, run.status)),
              h('td', null, `${run.referenceOverall ?? '—'} / ${run.candidateOverall ?? '—'}`),
              h('td', null, fmtTime(run.createdAt)))))))) : null,
        data?.snapshots?.length ? h(Card, { title: '参考快照' },
          h('div', { className: 'evo-list' }, data.snapshots.map(snapshot => h('div', { key: snapshot.id, className: 'evo-rec' },
            h('div', { className: 'evo-row between' },
              h('span', { className: 'evo-mono' }, snapshot.id),
              h('span', { className: 'evo-meta' }, `${fmtBytes(snapshot.bytes)} · ${fmtTime(snapshot.modifiedAt)}`)))))) : null)
    }

    /** Line-level review diff: trim the common head/tail, cap the changed block. */
    function diffBundles(bundle, baseline) {
      const base = new Map((baseline ?? []).map(file => [file.name, file.content]))
      const next = new Map((bundle ?? []).map(file => [file.name, file.content]))
      return [...new Set([...base.keys(), ...next.keys()])]
        .filter(name => (base.get(name) ?? '') !== (next.get(name) ?? ''))
        .map(name => {
          const left = (base.get(name) ?? '').split('\n'), right = (next.get(name) ?? '').split('\n')
          let start = 0
          while (start < left.length && start < right.length && left[start] === right[start]) start += 1
          let endLeft = left.length, endRight = right.length
          while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) { endLeft -= 1; endRight -= 1 }
          const limit = 300, lines = []
          for (let index = 0; index < Math.min(endLeft - start, limit); index += 1) lines.push({ kind: 'remove', text: left[start + index] })
          for (let index = 0; index < Math.min(endRight - start, Math.max(0, limit - lines.length)); index += 1) lines.push({ kind: 'add', text: right[start + index] })
          return { name, lines, omitted: (endLeft - start) + (endRight - start) - lines.length }
        })
    }

    function SettingsTab({ refreshStatus, notify, refreshKey }) {
      const [config, setConfig] = useState(null)
      const [draft, setDraft] = useState(null)
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)
      const [resetArmed, setResetArmed] = useState(false)
      const [reload, setReload] = useState(0)
      const load = useCallback(async signal => {
        setError('')
        try {
          const result = await request('/config', undefined, signal)
          if (!signal?.aborted) setConfig(result)
        } catch (failure) {
          if (!signal?.aborted) setError(failure.message)
        }
      }, [])
      useEffect(() => {
        const controller = new AbortController()
        void load(controller.signal)
        return () => controller.abort()
      }, [load, refreshKey, reload])
      useEffect(() => {
        if (config) setDraft(clone(config.values) ?? {})
      }, [config])
      useEffect(() => {
        if (!resetArmed) return undefined
        const timer = setTimeout(() => setResetArmed(false), 4000)
        return () => clearTimeout(timer)
      }, [resetArmed])
      const fields = config?.fields ?? []
      const groups = []
      for (const field of fields) {
        let group = groups.find(item => item.name === field.group)
        if (!group) {
          group = { name: field.group, fields: [] }
          groups.push(group)
        }
        group.fields.push(field)
      }
      const valueOf = field => readPath(draft, field.path)
      const setField = (field, value) => setDraft(current => writePath(current ?? {}, field.path, value))
      const toggleKind = (field, value) => {
        const current = valueOf(field)
        const next = Array.isArray(current) ? (current.includes(value) ? current.filter(item => item !== value) : [...current, value]) : [value]
        setField(field, next)
      }
      const validate = () => {
        for (const field of fields) {
          const value = valueOf(field)
          if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return `${field.label} 需要填写数字`
          if (field.type === 'switch' && typeof value !== 'boolean') return `${field.label} 状态无效`
          if (field.type === 'select' && !field.options?.some(option => option.value === value)) return `${field.label} 取值无效`
          if (field.type === 'multi' && !Array.isArray(value)) return `${field.label} 取值无效`
        }
        return ''
      }
      async function save() {
        const problem = validate()
        if (problem) {
          setError(problem)
          return
        }
        const patch = diffPatch(config.values, draft)
        if (Object.keys(patch).length === 0) {
          notify('ok', '没有需要保存的更改')
          return
        }
        setSaving(true)
        setError('')
        try {
          await request('/config', { patch })
          notify('ok', '已保存，插件已重新加载')
          setReload(value => value + 1)
          await refreshStatus()
        } catch (failure) {
          setError(failure.message)
        } finally {
          setSaving(false)
        }
      }
      async function reset() {
        if (!resetArmed) {
          setResetArmed(true)
          return
        }
        setResetArmed(false)
        setSaving(true)
        setError('')
        try {
          await request('/config/reset', {})
          notify('ok', '已恢复继承默认')
          setReload(value => value + 1)
          await refreshStatus()
        } catch (failure) {
          setError(failure.message)
        } finally {
          setSaving(false)
        }
      }
      function control(field) {
        const value = valueOf(field)
        if (field.type === 'switch') {
          return h('label', { key: field.path.join('.'), className: 'evo-check' },
            h('input', {
              type: 'checkbox',
              checked: value === true,
              disabled: saving,
              onChange: event => setField(field, event.target.checked),
            }),
            h('span', null, field.label),
            field.hint ? h('span', { className: 'evo-hint' }, field.hint) : null)
        }
        if (field.type === 'number') {
          return h(Field, { key: field.path.join('.'), label: field.label },
            h('input', {
              type: 'number',
              value: value ?? '',
              min: field.min,
              max: field.max,
              step: field.step,
              disabled: saving,
              onChange: event => setField(field, event.target.value === '' ? '' : Number(event.target.value)),
            }),
            field.hint ? h('span', { className: 'evo-hint' }, field.hint) : null)
        }
        if (field.type === 'select') {
          return h(Field, { key: field.path.join('.'), label: field.label },
            h('select', { value: value ?? '', disabled: saving, onChange: event => setField(field, event.target.value) },
              field.options.map(option => h('option', { key: option.value, value: option.value }, option.label))),
            field.hint ? h('span', { className: 'evo-hint' }, field.hint) : null)
        }
        return h('div', { key: field.path.join('.'), className: 'evo-col' },
          h('span', { className: 'evo-hint' }, field.label),
          h('div', { className: 'evo-row' }, field.options.map(option => h('button', {
            key: option.value,
            type: 'button',
            disabled: saving,
            'aria-pressed': Array.isArray(value) && value.includes(option.value),
            className: Array.isArray(value) && value.includes(option.value) ? 'evo-chip ok' : 'evo-chip',
            onClick: () => toggleKind(field, option.value),
          }, option.label))),
          field.hint ? h('span', { className: 'evo-hint' }, field.hint) : null)
      }
      if (!config && !error) return h('p', { className: 'evo-hint' }, '正在读取配置…')
      if (!config) return h(Failure, { error, onRetry: () => setReload(value => value + 1) })
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: () => setReload(value => value + 1) }),
        config.available === false ? h('div', { className: 'evo-alert warn block', role: 'status' },
          h('strong', null, '未找到 continual-harness 配置条目'),
          h('span', null, '运行 npm run setup:components 后重启面板；配置写入依赖 profile 的 cordis.patch.yml。')) : null,
        config.available && config.active === false ? h('div', { className: 'evo-alert warn block', role: 'status' },
          h('strong', null, '插件未启用'), h('span', null, '启用后配置才会生效。')) : null,
        groups.map(group => h(Card, { key: group.name, title: group.name },
          h('div', { className: 'evo-row' }, group.fields.filter(field => field.type !== 'multi').map(control)),
          group.fields.filter(field => field.type === 'multi').map(control))),
        config.available ? h(Card, { title: '保存' },
          h('div', { className: 'evo-row' },
            button(saving ? '保存中…' : '保存', () => { void save() }, { kind: 'primary', disabled: saving }),
            button('重新读取', () => setReload(value => value + 1), { kind: 'quiet', disabled: saving }),
            button(resetArmed ? '确认恢复继承默认' : '恢复继承默认', () => { void reset() }, { kind: 'danger', disabled: saving })),
          h('p', { className: 'evo-hint' }, '保存会通过 profile 配置写入并重新加载 continual-harness；只写入发生变化的字段。恢复继承默认会清除 profile 覆盖。'),
          h('div', { className: 'evo-hint evo-col' },
            h('span', null, `数据根目录：${config.harnessRoot}`),
            h('span', null, `技能目录：${config.skillsDir}`),
            h('span', null, `配置写入：${config.documentPath}`))) : null)
    }

    const APPROVAL_SOURCE_LABELS = { daydream: '白日梦', autodream: '旧精炼（已归档）', manual: '手动', model: '模型自查' }

    /**
     * 审批 — skill candidates only.
     *
     * Each owner approves its own: skill candidates here (continual-harness), persona proposals in
     * the 人格 panel, memory pins in the 记忆卡片 panel. This board therefore reads one source, so a
     * failed read can never be mistaken for an empty queue.
     */
    function ApprovalBoard({ refreshKey }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [openId, setOpenId] = useState('')
      const [detail, setDetail] = useState(null)
      const [detailError, setDetailError] = useState('')
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState('')
      const load = useCallback(async signal => {
        try {
          const result = await request('/approvals', undefined, signal)
          if (!signal?.aborted) { setData(result); setError('') }
        } catch (failure) { if (!signal?.aborted) setError(failure.message) }
      }, [])
      useEffect(() => {
        const controller = new AbortController()
        void load(controller.signal)
        return () => controller.abort()
      }, [load, refreshKey])

      const openDetail = async item => {
        if (openId === item.id) { setOpenId(''); setDetail(null); return }
        setOpenId(item.id); setDetail(null); setDetailError('')
        try {
          const pending = await harnessRequest('/panel/pending')
          const found = (pending.pending ?? []).find(candidate => candidate.candidateId === item.ownerId)
          setDetail(found ? { bundles: diffBundles(found.bundle, found.baselineBundle) } : null)
          if (!found) setDetailError('这条候选已不在待批列表里，可能已被处理。')
        } catch (failure) { setDetailError(failure.message) }
      }

      const decide = async (item, action) => {
        setBusy(item.id); setMessage('')
        try {
          // The digest is the one this row was rendered with; a changed candidate is refused upstream.
          await harnessRequest('/panel/decide', { candidateId: item.ownerId, decision: action === 'approve' ? 'approved' : 'rejected', confirm: true, expectedBundleDigest: item.digest })
          setMessage(action === 'approve' ? '已批准' : '已拒绝')
          setOpenId(''); setDetail(null)
          await load()
        } catch (failure) { setError(failure.message) } finally { setBusy('') }
      }

      if (!data && !error) return h('p', { className: 'evo-hint' }, '正在读取技能候选…')
      const items = data?.items ?? []
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: () => { void load() } }),
        message ? h('p', { className: 'evo-hint', role: 'status' }, message) : null,
        // A failed read is not an empty read: say which source is missing.
        data?.partial ? h('div', { className: 'evo-alert danger', role: 'alert' },
          h('span', null, '技能来源暂时取不到，这不代表没有待批候选。'),
          h('p', { className: 'evo-hint' }, '组件可能还是旧构建：停面板后跑 `node scripts/setup-continual-harness.mjs`，再启动。')) : null,
        h(Card, { title: '技能候选', actions: button('刷新', () => { void load() }, { kind: 'quiet' }) },
          items.length ? h('div', { className: 'evo-list' }, items.map(item => h('div', { key: item.id, className: 'evo-rec' },
            h('div', { className: 'evo-row between' },
              h('strong', null, item.target || '未命名技能'),
              h(Badge, { kind: item.supersededBy ? 'warn' : '' }, APPROVAL_SOURCE_LABELS[item.source] ?? item.source)),
            h('div', { className: 'evo-meta' },
              h('span', null, item.summary),
              item.diff ? h('span', null, `+${item.diff.added ?? 0} / −${item.diff.removed ?? 0}`) : null,
              h('span', null, `${item.evidence.total} 条证据`),
              h('span', null, fmtTime(item.stagedAt)),
              item.stale ? h('span', { className: 'evo-chip warn' }, '超过 30 天') : null),
            item.supersededBy ? h('p', { className: 'evo-hint' }, '已被更新的同技能候选覆盖；若仍批准，发布时会因基线变化被拒。') : null,
            h('div', { className: 'evo-row' },
              button(openId === item.id ? '收起差异' : '看差异', () => { void openDetail(item) }, { kind: 'quiet' })),
            openId === item.id ? h('div', null,
              detailError ? h('p', { className: 'evo-hint', role: 'alert' }, detailError) : null,
              detail?.bundles?.length ? detail.bundles.map(file => h('div', { key: file.name },
                h('p', { className: 'evo-mono' }, file.name),
                h('pre', { className: 'evo-pre' }, file.lines.map(line => `${line.kind === 'add' ? '+' : '−'} ${line.text}`).join('\n')))) : null,
              // Nothing is approved before a person has seen what it changes.
              detail ? h('div', { className: 'evo-row' },
                button(busy === item.id ? '处理中…' : '批准', () => { void decide(item, 'approve') }, { kind: 'primary', disabled: busy === item.id }),
                button('拒绝', () => { void decide(item, 'reject') }, { kind: 'danger', disabled: busy === item.id })) : null) : null)))
            : data?.partial ? null
              : h(Empty, null, '没有待批技能。精炼产出的技能候选会出现在这里；人格提案在「人格」面板审批，记忆常驻在「记忆卡片」面板审批。')))
    }

    // The gate stores English enum values; the page reads Chinese.
    const GATE_VERDICT_LABELS = {
      approved: '已应用', declined: '技能侧无事可记', failed: '执行失败', assessed: '已评估', deferred: '已延后',
    }

    /**
     * 白日梦 is an observability page now: the harness's own refinement journal, the skills its owner
     * published, and the verdicts the gate left behind. Nothing here starts a run or edits a setting.
     */
    /** An archived manifest past the read cap reports its size, not a count we never read. */
    function archiveCount(count, sizeBytes, unit) {
      if (Number.isFinite(count)) return `${count} ${unit}`
      const mb = Number.isFinite(sizeBytes) && sizeBytes > 0 ? `${(sizeBytes / 1024 / 1024).toFixed(0)} MB` : '超出统计上限'
      return `未计数（档案 ${mb}）`
    }

    /** Why the chain is (not) dreaming right now, in the owner's words. */
    const DREAM_GATE_LABELS = {
      eligible: '条件已满足，下一个检查点会做一次梦',
      disabled: '做梦已关闭',
      cooldown: '冷却中（一次完整的梦之后默认等 12 小时）',
      cooldown_empty: '刚做过一次空梦，短冷却中（默认 2 小时）',
      insufficient_sessions: '还没有新的会话',
      insufficient_evidence: '新的原话还不够（默认至少 5 条）',
      insufficient_signal: '新的原话里没有纠正或偏好信号',
      not_checked: '还没检查过（启动后立刻会查一次）',
      persona_unavailable: '人格未初始化或未启用，暂时无梦可做',
      no_model: '没有可用的默认模型',
      evidence_unavailable: '读不到会话记录',
    }
    const DREAM_OUTCOME_LABELS = { dreamed: '出了提案', empty: '什么都没改', failed: '失败', skipped: '看过了但没做成' }

    function dreamGateText(gate) {
      const reason = String(gate?.reason ?? 'not_checked')
      if (reason.startsWith('dreamed:')) return '上一次做梦留下了一条提案，等人在审批里处理'
      if (reason.startsWith('empty:')) return '上一次做梦什么都没改'
      if (reason.startsWith('failed:')) return `上一次做梦失败：${reason.slice(7)}`
      return DREAM_GATE_LABELS[reason] ?? reason
    }

    /**
     * The dream prompt: what the dreamer reads, and how restrained it is.
     *
     * The prompt is content, so it is edited here and stored next to the journal — not folded
     * into the config form. The guards that must not move (the four writable fields, the
     * verbatim quote) live in code, so rewriting this text changes taste, never boundaries.
     */
    function DreamPromptCard({ refreshKey, notify }) {
      const [data, setData] = useState(null)
      const [draft, setDraft] = useState('')
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)
      const [armed, setArmed] = useState(false)
      const [message, setMessage] = useState('')
      const [reload, setReload] = useState(0)
      const load = useCallback(async signal => {
        setError('')
        try {
          const result = await request('/dream/prompt', undefined, signal)
          if (!signal?.aborted) { setData(result); setDraft(result.text ?? '') }
        } catch (failure) { if (!signal?.aborted) setError(failure.message) }
      }, [])
      useEffect(() => {
        const controller = new AbortController()
        void load(controller.signal)
        return () => controller.abort()
      }, [load, refreshKey, reload])
      useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(false), 4000)
        return () => clearTimeout(timer)
      }, [armed])
      async function save() {
        setSaving(true); setError(''); setMessage('')
        try {
          await request('/dream/prompt', { text: draft })
          setMessage('已保存，下一次做梦生效')
          notify('ok', '做梦提示词已保存')
          setReload(value => value + 1)
        } catch (failure) { setError(failure.message) } finally { setSaving(false) }
      }
      async function restore() {
        if (!armed) { setArmed(true); return }
        setArmed(false); setSaving(true); setError(''); setMessage('')
        try {
          await request('/dream/prompt', { restore: true })
          setMessage('已恢复内置默认，历史版本仍保留')
          setReload(value => value + 1)
        } catch (failure) { setError(failure.message) } finally { setSaving(false) }
      }
      async function loadVersion(digest) {
        setError('')
        try {
          const version = await request(`/dream/prompt?version=${encodeURIComponent(digest)}`)
          setDraft(version.text ?? '')
          setMessage('已载入历史版本，保存后才生效')
        } catch (failure) { setError(failure.message) }
      }
      const versions = data?.versions ?? []
      return h(Card, {
        title: '做梦提示词',
        actions: button('重新读取', () => setReload(value => value + 1), { kind: 'quiet', disabled: saving }),
      },
      h(Failure, { error, onRetry: () => setReload(value => value + 1) }),
      h('p', { className: 'evo-hint' }, '做梦只看你说了什么和人格文件，然后把提案放进「人格」面板等你批准。这段文字决定它有多克制；升级不会覆盖你的编辑。'),
      h('label', { className: 'evo-field' },
        h('span', null, '提示词正文'),
        h('textarea', {
          value: draft,
          rows: 14,
          disabled: saving || data === null,
          spellCheck: false,
          onChange: event => setDraft(event.target.value),
        })),
      h('p', { className: 'evo-hint' }, '必须保留三个占位符：{{persona}}（六份人格文件）、{{turns}}（你的原话）、{{schema}}（输出格式）。少一个会被拒绝保存。'),
      h('div', { className: 'evo-row' },
        button(saving ? '保存中…' : '保存', () => { void save() }, { kind: 'primary', disabled: saving || data === null }),
        button(armed ? '确认恢复默认' : '恢复默认', () => { void restore() }, { kind: 'danger', disabled: saving || data === null })),
      message ? h('p', { className: 'evo-hint', role: 'status' }, message) : null,
      h('div', { className: 'evo-meta evo-col' },
        h('span', null, data?.source === 'custom'
          ? `当前：自定义 · 保存于 ${fmtTime(data.savedAt)} · ${data.digest}`
          : '当前：内置默认')),
      versions.length
        ? h('div', { className: 'evo-row' },
          h('span', { className: 'evo-hint' }, `历史版本 ${versions.length} 个`),
          h('select', {
            value: '',
            disabled: saving,
            onChange: event => { if (event.target.value) void loadVersion(event.target.value) },
          },
          h('option', { value: '' }, '载入历史版本…'),
          versions.map(version => h('option', { key: version.digest, value: version.digest }, `${fmtTime(version.at)} · ${version.digest}`))))
        : null)
    }

    /** 「人格 → 进化提案」里还有多少条待批；读不到就说不知道（null），不报 0。 */
    async function readPersonaPending(signal) {
      try {
        const response = await fetch('/dsh-laputa/api/candidates', { credentials: 'same-origin', signal })
        if (!response.ok) return null
        const body = await response.json()
        const list = Array.isArray(body?.candidates) ? body.candidates : []
        return list.filter((candidate) => candidate?.status === 'pending').length
      } catch { return null }
    }

    function DaydreamTab({ refreshKey, notify }) {
      const [data, setData] = useState(null)
      const [personaPending, setPersonaPending] = useState(null)
      const [harnessRoot, setHarnessRoot] = useState('')
      const [error, setError] = useState('')
      // The harness home is only needed by the empty state; a failed status read must not cost the page.
      const load = useCallback(async signal => {
        try {
          const [result, status, persona] = await Promise.all([
            request('/daydream', undefined, signal),
            request('/status', undefined, signal).catch(() => null),
            readPersonaPending(signal),
          ])
          if (signal?.aborted) return
          setData(result)
          setPersonaPending(persona)
          setHarnessRoot(typeof status?.harnessRoot === 'string' ? status.harnessRoot : '')
          setError('')
        } catch (failure) { if (!signal?.aborted) setError(failure.message) }
      }, [])
      useEffect(() => {
        const controller = new AbortController()
        void load(controller.signal)
        return () => controller.abort()
      }, [load, refreshKey])
      if (!data && !error) return h('p', { className: 'evo-hint' }, '正在读取白日梦…')
      // A failed read is not an empty one: never say "还没有发生过精炼" when the API did not answer.
      if (!data) return h(Failure, { error, onRetry: () => { void load() } })
      const gate = data?.gate ?? { lastVerdict: null }
      const lastAt = gate.lastAt ? Date.parse(gate.lastAt) : Number.NaN
      const running = Number.isFinite(lastAt) && Date.now() - lastAt < 24 * 60 * 60 * 1000
      const refinements = Array.isArray(data?.refinements) ? data.refinements : []
      const live = Array.isArray(data?.live) ? data.live : []
      const daydream = data?.archive?.daydream ?? {}
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: () => { void load() } }),
        h(Card, { title: '运行状态', actions: button('刷新', () => { void load() }, { kind: 'quiet' }) },
          gate.lastVerdict
            ? h(React.Fragment, null,
              h('p', null, `自动精炼：${running ? '近 24 小时有判定，运行中' : '近 24 小时没有新判定'}`),
              h('div', { className: 'evo-row' },
                h(Badge, { kind: outcomeTone(gate.lastVerdict) }, GATE_VERDICT_LABELS[gate.lastVerdict] ?? gate.lastVerdict),
                h('span', { className: 'evo-meta' }, fmtTime(gate.lastAt)),
                h('span', { className: 'evo-meta' }, `近期复审 ${gate.reviews ?? 0} 次`)),
              gate.lastReason ? h('p', { className: 'evo-hint' }, gate.lastReason) : null)
            : h(Empty, null, `进化由 continual-harness 驱动（数据在 ${harnessRoot || 'continual-harness 数据根目录'}）。这里没有数据表示还没有发生过精炼，不是功能坏了。`)),
        personaPending !== null && personaPending > 0
          ? h(Card, { title: '人格提案' },
            h('p', null, `${personaPending} 条人格提案待批——它们只从「人格 → 进化提案」批准；这一页管的是能力侧自动精炼，不会替你决定人格提案。`))
          : null,
        h(Card, { title: '最近精炼' },
          refinements.length
            ? h('div', { className: 'evo-list' }, refinements.slice(0, 20).map((record, index) => h('div', {
              key: record.id || `${record.committedAt}-${index}`,
              className: 'evo-rec',
            },
              h('div', { className: 'evo-row between' },
                h('strong', null, record.summary || record.id || '未命名精炼'),
                h('span', { className: 'evo-meta' }, fmtTime(record.committedAt))),
              h('div', { className: 'evo-meta' },
                h(Badge, null, record.scope === 'session' ? (record.sessionKey ? `会话 ${shortId(record.sessionKey)}` : '会话') : '全局'),
                h('span', null, `应用 ${record.applied ?? 0} 条`),
                record.rejected ? h('span', null, `拒绝 ${record.rejected} 条`) : null,
                record.rollbackOf ? h(Badge, { kind: 'warn' }, `回滚 ${shortId(record.rollbackOf)}`) : null))))
            : h(Empty, null, '还没有精炼记录；continual-harness 提交一次精炼后，这里按时间倒序列出。')),
        h(Card, { title: '已发布技能' },
          live.length
            ? h('div', { className: 'evo-list' }, live.map(item => h('div', { key: item.skillId || item.publicationId, className: 'evo-rec' },
              h('div', { className: 'evo-row between' },
                h('strong', null, item.skillId || '未命名技能'),
                h('span', { className: 'evo-chip' }, `v${item.version ?? '?'}`)),
              h('div', { className: 'evo-meta' },
                h('span', null, `发布于 ${fmtTime(item.publishedAt)}`),
                item.bundleDigest ? h('span', { className: 'evo-mono' }, shortId(item.bundleDigest, 12)) : null))))
            : h(Empty, null, '还没有已发布的技能；在「审批」中批准候选后，这里才会出现。')),
        h('p', { className: 'evo-hint' },
          `归档（旧实现，只读）：旧白日梦窗口 ${archiveCount(daydream.windows, daydream.sizeBytes, '个')}（最后 ${fmtTime(daydream.lastAt)}）。这份是 2026-12-03 退役时的历史档案，不会再新增。人格链（黑日梦）在「黑日梦」页，不在这张能力表里。`))
    }

    function DreamTab({ refreshKey, notify }) {
      const [state, setState] = useState(null)
      const [personaPending, setPersonaPending] = useState(null)
      const [archive, setArchive] = useState(null)
      const [error, setError] = useState('')
      const [dreaming, setDreaming] = useState(false)
      const [note, setNote] = useState('')
      // The journal and the retired request archive are two reads: the archive only decorates the
      // footer, so a failed archive read must not blank the dreams themselves.
      const load = useCallback(async signal => {
        try {
          const [journal, board, persona] = await Promise.all([
            request('/dream', undefined, signal),
            request('/daydream', undefined, signal).catch(() => null),
            readPersonaPending(signal),
          ])
          if (signal?.aborted) return
          setState(journal)
          setPersonaPending(persona)
          setArchive(board?.archive?.dream ?? null)
          setError('')
        } catch (failure) { if (!signal?.aborted) setError(failure.message) }
      }, [])
      useEffect(() => {
        const controller = new AbortController()
        void load(controller.signal)
        return () => controller.abort()
      }, [load, refreshKey])
      async function runDream() {
        setDreaming(true); setNote(''); setError('')
        try {
          const result = await request('/dream/run', {})
          setNote(result?.outcome
            ? `本次：${DREAM_OUTCOME_LABELS[result.outcome] ?? result.outcome}${result.reason ? ` · ${result.reason}` : ''}`
            : `没有做梦：${DREAM_GATE_LABELS[result?.reason] ?? result?.reason ?? '未知原因'}`)
          await load()
        } catch (failure) { setError(failure.message) } finally { setDreaming(false) }
      }
      if (!state && !error) return h('p', { className: 'evo-hint' }, '正在读取黑日梦…')
      if (!state) return h(Failure, { error, onRetry: () => { void load() } })
      const old = archive ?? {}
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: () => { void load() } }),
        h('p', { className: 'evo-hint' },
          '这条链只改人格（IDENTITY / RELATIONSHIP / DREAM / DARK），不碰能力；提案往文件末尾追加一行，进「人格 → 提案」等人批。能力那一侧在「白日梦」页。'
          + (personaPending !== null && personaPending > 0 ? ` 人格提案 ${personaPending} 条待批：去「人格 → 进化提案」批准。` : '')),
        h(Card, {
          title: '最近的梦',
          actions: h(React.Fragment, null,
            button(dreaming ? '做梦中…' : '现在做一次梦', () => { void runDream() }, { kind: 'primary', disabled: dreaming }),
            button('刷新', () => { void load() }, { kind: 'quiet', disabled: dreaming })),
        },
        state
          ? h(React.Fragment, null,
            h('p', null, `下次做梦：${dreamGateText(state.gate)}`),
            h('div', { className: 'evo-meta' },
              h('span', null, `已记录的会话 ${state.sessions ?? 0} 个`),
              h('span', null, state.config?.enabled === false ? '做梦已关闭' : `冷却 ${state.config?.cooldownHours ?? 12}h / 空梦 ${state.config?.emptyCooldownHours ?? 2}h`),
              h('span', null, `上限 ${state.config?.maxRefs ?? 300} 条原话 / ${state.config?.maxSessions ?? 6} 个会话`)),
            note ? h('p', { className: 'evo-hint', role: 'status' }, note) : null,
            (state.runs ?? []).length
              ? h('div', { className: 'evo-list' }, state.runs.map(run => h('div', { key: run.id, className: 'evo-rec' },
                h('div', { className: 'evo-row between' },
                  h('strong', null, run.dream || '（这次没有留下叙述）'),
                  h(Badge, { kind: run.outcome === 'failed' ? 'error' : run.outcome === 'dreamed' ? 'ok' : '' }, DREAM_OUTCOME_LABELS[run.outcome] ?? run.outcome)),
                h('div', { className: 'evo-meta' },
                  h('span', null, fmtTime(run.at)),
                  h('span', null, `${run.refs?.sessions ?? 0} 会话 / ${run.refs?.messages ?? 0} 条原话`),
                  run.field ? h('span', null, `人格 · ${run.field}`) : null,
                  run.sentence ? h('span', null, '追加一行') : null,
                  run.candidateId ? h('span', null, '已进人格面板，等人批') : null,
                  run.trigger === 'manual' ? h('span', null, '手动触发') : null),
                run.outcome !== 'dreamed' && run.reason ? h('p', { className: 'evo-hint' }, run.reason) : null)))
              : h(Empty, null, '还没有做过梦。它每 15 分钟检查一次，满足条件（冷却结束 + 有新的原话）后自己做一次；也可以点上面的按钮立刻做一次。'))
          : h('p', { className: 'evo-hint' }, '正在读取做梦记录…')),
        h(DreamPromptCard, { refreshKey, notify }),
        h('p', { className: 'evo-hint' },
          `归档（旧实现，只读）：旧黑日梦请求 ${archiveCount(old.requests, old.sizeBytes, '条')}（最后 ${fmtTime(old.lastAt)}）。2026-12-03 退役时的历史档案，不会再新增；当前这条链的记录在上面「最近的梦」里。`))
    }

    function EvolutionPanel() {
      const [tab, setTab] = useState('overview')
      const [status, setStatus] = useState(null)
      const [statusError, setStatusError] = useState('')
      const [toast, setToast] = useState(null)
      const [refreshKey, setRefreshKey] = useState(0)
      const bodyRef = useRef(null)
      const notify = useCallback((kind, text) => setToast({ kind, text, at: Date.now() }), [])
      const closeToast = useCallback(() => setToast(null), [])
      const refreshStatus = useCallback(async () => {
        try {
          const data = await request('/status')
          setStatus(data)
          setStatusError('')
          return data
        } catch (failure) {
          setStatusError(failure.message)
          return null
        }
      }, [])
      useEffect(() => { void refreshStatus() }, [refreshStatus])
      useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0 }, [tab])
      const refresh = useCallback(async () => {
        setRefreshKey(value => value + 1)
        await refreshStatus()
      }, [refreshStatus])
      let content = null
      if (tab === 'overview') content = h(OverviewTab, { refreshKey, refreshStatus })
      else if (tab === 'daydream') content = h(DaydreamTab, { refreshKey, notify })
      else if (tab === 'dream') content = h(DreamTab, { refreshKey, notify })
      else if (tab === 'approvals') content = h(ApprovalBoard, { refreshKey })
      else if (tab === 'entries') content = h(EntriesTab, { refreshKey, notify })
      else if (tab === 'benchmark') content = h(BenchmarkTab, { refreshKey })
      else content = h(SettingsTab, { refreshStatus, notify, refreshKey })
      const tabItems = TABS.map(([id, label]) => ({ id, label }))
      const onTabKeyDown = (event, index) => {
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          const next = event.key === 'Home' ? 0 : tabItems.length - 1
          setTab(tabItems[next].id)
          if (typeof document !== 'undefined') document.getElementById(`evo-tab-${tabItems[next].id}`)?.focus()
          return
        }
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
        if (!step) return
        event.preventDefault()
        const next = (index + step + tabItems.length) % tabItems.length
        setTab(tabItems[next].id)
        if (typeof document !== 'undefined') document.getElementById(`evo-tab-${tabItems[next].id}`)?.focus()
      }
      const dots = [
        h('span', { key: 'status', className: `evo-dot ${status?.active ? 'ok' : status ? 'warn' : ''}` },
          status ? (status.active ? '进化运行中' : '未启用') : '正在读取状态'),
        h('span', { key: 'entries', className: 'evo-dot' }, `经验 ${status?.entries ?? 0} 条`),
        h('span', { key: 'readonly', className: 'evo-dot' }, '条目只读'),
        statusError ? h('span', { key: 'error', className: 'evo-dot bad' }, '状态读取失败') : null,
      ].filter(Boolean)
      return h('main', { className: 'evolution-panel' },
        h('header', { className: 'evo-head' },
          h('div', { className: 'evo-head-main' },
            h('p', { className: 'evo-kicker' }, 'DSH · 持续进化'),
            h('h1', null, '进化'),
            h('p', { className: 'evo-sub' }, '经验条目 · 复审 · 基准回归')),
          h('div', { className: 'evo-head-actions' },
            h('div', { className: 'evo-dots' }, ...dots),
            button('刷新', () => { void refresh() }))),
        h('div', { className: 'evo-alerts' },
          statusError ? h('div', { className: 'evo-alert danger', role: 'alert' },
            h('span', null, statusError),
            button('重试', () => { void refresh() }, { kind: 'quiet' })) : null),
        h('div', { className: 'evo-tabs', role: 'tablist', 'aria-label': '进化导航' },
          tabItems.map((item, index) => h('button', {
            key: item.id,
            id: `evo-tab-${item.id}`,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === item.id,
            'aria-controls': `evo-panel-${item.id}`,
            tabIndex: tab === item.id ? 0 : -1,
            className: tab === item.id ? 'evo-tab on' : 'evo-tab',
            onClick: () => setTab(item.id),
            onKeyDown: event => onTabKeyDown(event, index),
          }, item.label))),
        h('div', { className: 'evo-body', ref: bodyRef },
          h('div', {
            id: `evo-panel-${tab}`,
            role: 'tabpanel',
            'aria-labelledby': `evo-tab-${tab}`,
            tabIndex: 0,
            className: 'evo-stack',
          }, content)),
        h(Toast, { toast, onClose: closeToast }))
    }

    function EvolutionSettingsRow({ openPanel }) {
      const developerOff = useDeveloperModeOff()
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const load = useCallback(async () => {
        try {
          const data = await request('/status')
          setStatus(data)
          setError('')
        } catch (failure) {
          setStatus(null)
          setError(failure.message)
        }
      }, [])
      useEffect(() => { void load() }, [load])
      const chip = !status ? { tone: 'bad', text: '未连接' }
        : status.installed === false ? { tone: 'warn', text: '未安装' }
          : !status.active ? { tone: 'warn', text: '未启用' }
            : { tone: 'ok', text: '运行中' }
      return h('div', { className: 'evo-settings-row' },
        h('div', { className: 'evo-settings-main' },
          h('div', { className: 'evo-settings-title' }, '进化'),
          h('div', { className: 'evo-settings-desc' }, status?.installed === false
            ? '未安装 continual-harness：运行 npm run setup:components 后重启面板。'
            : '持续进化：经验注入、复审与基准（continual-harness）。'),
          error ? h('div', { className: 'evo-settings-error', role: 'alert' }, error) : null),
        h('div', { className: 'evo-settings-right' },
          h('span', { className: `evo-settings-chip ${chip.tone === 'ok' ? 'ok' : chip.tone}` }, chip.text),
          button('管理', () => { openPanel() })))
    }

    function Icon({ size = 20 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        'aria-hidden': true,
      },
        h('circle', { cx: 12, cy: 12, r: 3.2 }),
        h('path', { d: 'M12 3v4' }),
        h('path', { d: 'M12 17v4' }),
        h('path', { d: 'M4.9 7.5l3.2 2.4' }),
        h('path', { d: 'M15.9 14.1l3.2 2.4' }),
        h('path', { d: 'M4.9 16.5l3.2-2.4' }),
        h('path', { d: 'M15.9 9.9l3.2-2.4' }))
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        if (typeof document !== 'undefined') {
          // One sheet for every mount: the panel and the settings row. Rendering it inside the panel
          // made the settings row plain HTML — it lives outside that subtree.
          const style = document.createElement('style')
          style.id = 'dsh-evolution-css'
          style.textContent = `${EVO_CSS}\n${ROW_CSS}`
          document.head.appendChild(style)
          ctx.effect(() => () => { style.remove() }, 'dsh-evolution: panel and row styles')
        }
        const openPanel = () => {
          try { ctx.layout.selectPanel('evolution') } catch { /* panel registry not ready */ }
          try {
            const entries = ctx.slots.entriesOfSlot?.('sidebar.settings') ?? []
            const settings = entries[0]?.store?.create?.()
            settings?.actions?.close?.()
          } catch { /* settings shell not mounted */ }
        }
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'evolution', inject: () => ({}) }, EvolutionPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'evolution', order: 15, label: () => '进化',
        }, Icon))
        ctx.slots.inject('settings.general.item', () => ctx.slots.register({
          name: 'settings.general.item', id: 'dsh-evolution', order: 92, inject: () => ({ openPanel }),
        }, EvolutionSettingsRow))
      },
    }
  },
})
