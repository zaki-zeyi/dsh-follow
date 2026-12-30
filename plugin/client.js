(() => {
const client = {
  id: 'dsh-follow',
  factory: (require) => {
    const React = require('react'), h = React.createElement;
    const isEnglish = () => !/^zh(?:-|$)/i.test(hostContext?.locale?.getLocale()?.active ?? 'zh');
    const language = () => isEnglish() ? 'en' : 'zh';
    const panelTitle = () => isEnglish() ? 'News Tracker' : '资讯追踪平台';
    const updateSlot = 'industry-research.registry-update';
    let hostContext, lastTask = '';

    // Alpha of src/assets/workbench-logo.png, cropped to its artwork and sampled at 48px.
    // Inline so the DSH entry draws even before the workbench server or frame loads.
    const sidebarLogoMask = 'url(data:image/webp;base64,UklGRmIFAABXRUJQVlA4TFUFAAAvL8ALEAYGbdsIMn/at7t/CFkEBdi2TdvROmefl/9j27Zt27Zt223btt0d22jbiq3KS717tCagZ4pAKamvO33guL+cdsrvDnrTGh0VgiIU/E0ghY33mYv47D+v6SsbIv/QFCjlDqewOFacBJbH8ou5cgNN/UBgzXMOk3BYrIt+9pWv/e6qgCVhyw8GQPQnAmrag0kqv3jYcDXkl4MmshTUwCQvOoHxLOZlBYF8YNLXRWQ5lHhTJwae5TXUTozl0U/qAXkiYKqAkvKZxlAkmhpjCJQ+vkaRzWUdgDwwmYYimysmQSQKnpcsyHKbiGyuawvkQsAAFNj8rC7QUQQ+E0hfl5HNBTWAHmhQ3TWRRV8qDkz/UkyaOodsvpeXpqCWlnIE2fykGDBRq7jh5Fsxaea6yKJngEARsBRXcFV1YIoGr6KeFPkWk4EiF+oCBGhKGdcEDo0CpmhQXZr3PDA/UEweQEm+kUUDAQ+hJB8DU22Wo+i8wiD1iYpOLr8hm1FAQHGXhZVWg6KhCPhUlKBP5IHIE7XJDQQMRVZ0jFBgDsqgl4BAURFfoSDmB8MZoCdqlwQ2+FsLYIivkRO1Adru5dOMmuTyGwpt+VJvIBDNBKc7MLeBnJmOMuhxUMlNEX1NLQyy/YxCLY+ZCyQoWbLl18JnKBHMB6mUcE1Ev0sZj2xuA2Zah5DHihdWS0gNt9nhBz/5BxPE9AFCgy9QEFX3JHKoOz20eUvkjjj0thzulcaRF1FGBaAZykqUZKhd5ZayEHUQMAv5QVz/24nxCbsYLzpGqA30QElW+KP8qrxH5QUaigaVpMU9Tn5x5tEqYKJBNZFHT7iM2ask2i430FA0eAv5SRS6ioJrygANVIq7hnnTLTGbVJBkh9xAQzSlmpvCDq9sVgOBqBR2FvOhtJjNKog82iE30BANpiG3H9jskaKpmw9cxBxQShrZbJUbaIiA21DcF4FHXysOVIcSbojodb9i/lLc3yhyaJNsIEDRYDGP4rACx2PeVwhoqGhQEzn0qK0Yq7Rt8cihrXIBUwR0cV3c4/STsRANJwH9UJIlHo5DbW0UOYxD+5UCQkdkOYPC4YovvaCfbKC2kaFsQEn6G45s1mmFYsWjv3WFZIElyGNCDipKoAhcqexCYVVUxhXMD/L7TxSweMwTyoIsJ1AoHm0GiiEUXGlQQVpE39Ngk8ihRtYij5Ug5qK73Idih0MUDa8ELEUZdC9kPErytsJuCiKePNZWCTkK1MuubL8jz2kIye+0yAtqWIXckMgLePJo6xsBM1CSnUARsA4l2UX5NX64c+hBIA/UKuK0yKFeQGhKIWdEDk1TVdh949F4YB42r6Mku+kgAiYgy3Pq6o+88CLGqQv0jckM5HhOYyAQRcDnyOasEsZh/IOQ36WAukilLyvw6DYgUNGUkk4gmxPK6S2DnHDhRM8AgZEmoJ+0yKFNsgh1REAraWRzSWvlHMR4QTyE9JsopsxkURDTG6SaCegtg2xZIb+pTmDxHM8JzsgHVNEMpIRXMV4URGc1B2aKgJ6uoaR8qYN8xtgr4ul5kCIMBcllllPIhyXkgubATG0a+xV5CWa3AYqqYIT7bfKNPzWCUyVL/YJJyhcGuhKbC5oBmSKgqNcwlsNc8rapmqqklGIKKq2W3m630y1MwuHaKAVau4RsLmkOdwIZ6HuMl2AluOCE067gKSNgtmoKSaWVK8jmqka3KBpkm+I4liBZoYqXLFZ26AcRCpi0cBll0N6HIhDR2VP+EvBRxrfu0hiiaKiYtHQV881TFIFi1DbMSk9716c+8ZbHLNJfRSiKwExAI4f8oDUA) center / calc(100% - 1px) no-repeat';
    function SidebarIcon({ size = 20 }) {
      return h('svg', { width: size, height: size, 'aria-hidden': true,
        style: { filter: 'grayscale(1)', WebkitMask: sidebarLogoMask, mask: sidebarLogoMask },
      }, h('rect', { width: '100%', height: '100%', fill: 'currentColor' }));
    }

    function RegistryUpdateBridge({ scope, frame, frameOrigin }) {
      React.useEffect(() => {
        const manager = scope.remote.pluginManager;
        if (typeof manager?.listVersions !== 'function') return;
        let pending, disposed = false, version = null;
        const send = () => frame.current?.contentWindow?.postMessage({ type: 'industry-research:registry-version', version }, frameOrigin);
        const receive = event => {
          const target = frame.current?.contentWindow;
          if (!target || event.source !== target || event.origin !== frameOrigin) return;
          if (event.data?.type === 'industry-research:registry-version-request') send();
          if (event.data?.type === 'industry-research:open-update-details' && version && event.data.version === version &&
              window.navigator.userActivation?.isActive) {
            // Only navigate to this bundle's detail. The frame cannot name a target or install anything.
            scope.get('pluginNavigation')?.openBundle(client.id);
          }
        };
        const refresh = async () => {
          if (disposed) return;
          pending?.abort();
          const controller = pending = new AbortController();
          version = null;
          send();
          try {
            // The official RPC uses the actual installed package ID and refuses non-registry installs.
            const result = await manager.listVersions(client.id, {}, controller.signal);
            if (controller.signal.aborted || !result.ok || result.value?.status !== 'listed') return;
            // Match the Plugins panel's default candidate. The Host already orders newer versions.
            const candidate = result.value.versions.find(item => typeof item?.version === 'string' && item.bundle === true &&
              item.prerelease === false && item.incompatible === undefined && item.deprecated === undefined);
            if (candidate) { version = candidate.version; send(); }
          } catch { /* An unavailable manager must not interrupt the workbench. */ }
        };
        window.addEventListener('message', receive);
        const stopChanges = scope.remote.$on('plugin-manager/changed', refresh);
        const stopReset = scope.on('connection/reset', refresh);
        void refresh();
        return () => {
          disposed = true; stopChanges(); stopReset(); pending?.abort();
          window.removeEventListener('message', receive);
          if (version) { version = null; send(); }
        };
      }, [scope, frame, frameOrigin]);
      return null;
    }
    function GitHubAction({ subject }) {
      if (subject?.kind !== 'bundle' || !subject.pkg.rows.some(row =>
        row.rowId === 'dsh-industry-research' && row.moduleName === subject.pkg.name)) return null;
      return h('a', { href: 'https://github.com/zaki-zeyi/dsh-follow', target: '_blank', rel: 'noopener noreferrer',
        style: { display: 'inline-flex', alignItems: 'center', gap: 5, minHeight: 28, padding: '0 8px', borderRadius: 6,
          border: '1px solid var(--dsw-alias-line-default, #9aa49d)', color: 'var(--dsw-alias-label-primary, currentColor)',
          fontSize: 13, textDecoration: 'none' } }, 'GitHub', h('span', { 'aria-hidden': true }, '↗'));
    }
    function Panel({ SessionProvider, renderSlot }) {
      const frame = React.useRef(null), reference = React.useRef(null), revision = React.useRef(0), frameSource = React.useRef(null), pending = React.useRef(null);
      const [status, setStatus] = React.useState({ state: 'starting' }), [conversation, setConversation] = React.useState(null), [startupAttempt, setStartupAttempt] = React.useState(0);
      const productName = panelTitle();
      const [, setLanguage] = React.useState(language());
      const sendLocale = () => {
        if (status.state === 'ready') frame.current?.contentWindow?.postMessage({ type: 'industry-research:locale', language: language() }, status.url);
      };
      const disposeLease = lease => { if (lease && !lease.released) { lease.released = true; lease.value?.release(); } };
      const release = () => { disposeLease(reference.current); reference.current = null; };
      const discardPending = () => { disposeLease(pending.current); pending.current = null; };
      const showWorkbench = (taskId, publish = false) => {
        revision.current++; discardPending(); release(); setConversation(null); lastTask = taskId ?? '';
        frame.current?.contentWindow.postMessage({ type: 'industry-research:show-report', taskId: taskId ?? '', publish }, status.url);
      };
      React.useEffect(() => {
        let stopped = false, timer, controller, requestTimer;
        let deadline = Date.now() + 20000;
        let restart = startupAttempt > 0 && status.isolated === true;
        setStatus({ state: 'starting' });
        async function poll() {
          controller = new AbortController();
          try {
            // Race the request as well as abort it: a stalled browser transport must not leave the panel spinning forever.
            const next = await Promise.race([
              (async () => {
                const options = restart ? {method:'POST',headers:{'x-workbench-restart':'1'}} : {};
                restart = false;
                const response = await fetch('/industry-research/status', { ...options, signal: controller.signal, cache: 'no-store', credentials: 'same-origin' });
                if (response.status === 401 || response.status === 403) throw new Error((isEnglish() ? "Host authorization expired. Reopen the full URL generated on startup." : '宿主访问授权已失效，请使用服务启动时生成的完整链接重新打开'));
                if (!response.ok) throw new Error((isEnglish() ? "Can't connect to News Tracker. Check the host and retry." : '无法连接调研插件，请检查宿主服务后重试'));
                return response.json();
              })(),
              new Promise((_, reject) => { requestTimer = setTimeout(() => { controller.abort(); reject(new Error((isEnglish() ? "Connection timed out. Retry, refresh the page or reopen the startup URL." : '连接宿主超时，请重试；若其他宿主功能也未加载，请刷新页面或使用启动时生成的完整链接重新打开'))); }, Math.min(8000, Math.max(1, deadline - Date.now()))); }),
            ]);
            if (stopped) return;
            if (!next || !['ready', 'starting', 'error'].includes(next.state)) throw new Error((isEnglish() ? "Invalid startup status. Retry." : '宿主返回的启动状态无效，请重试'));
            if (next.state === 'starting' && Date.now() >= deadline) throw new Error((isEnglish() ? "Startup timed out. Check the host and retry." : '调研服务启动超时，请检查宿主服务后重试'));
            if (next.state === 'ready') deadline = Date.now() + 20000;
            setStatus(current => { if (next.state === 'ready' && (next.url !== current.url || next.version !== current.version)) frameSource.current = null; return next; });
            if (next.state !== 'error') timer = setTimeout(poll, next.state === 'ready' ? 2000 : 500);
          } catch (error) { if (!stopped) setStatus({ state: 'error', message: error.message }); }
          finally { clearTimeout(requestTimer); }
        }
        poll(); return () => { stopped = true; clearTimeout(timer); clearTimeout(requestTimer); controller?.abort(); };
      }, [startupAttempt]);
      React.useEffect(() => {
        if (status.state !== 'ready') return;
        let disposed = false;
        const filePickers = new Map();
        const receive = async event => {
          if (event.origin !== status.url || event.source !== frame.current?.contentWindow) return;
          const message = event.data;
          if (['industry-research:pick-file','industry-research:cancel-file-picker'].includes(message?.type)) {
            if (typeof message.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(message.requestId)) return;
            if (message.type === 'industry-research:cancel-file-picker') { filePickers.get(message.requestId)?.({cancelled:true}); return; }
            const replyFile = value => { if (!disposed) event.source.postMessage({type:'industry-research:file-result',requestId:message.requestId,...value},status.url); };
            if (filePickers.size) { replyFile({error:(isEnglish() ? "Finish choosing the file in the open file picker." : '文件选择器已打开，请先完成选择。')}); return; }
            const bridge = window.__DSH_HOST_PATHS__;
            if (typeof bridge?.pathFor !== 'function') { replyFile({error:(isEnglish() ? "Use DSH Desktop for local file paths or enter a web link." : '当前网页版无法获取原始本地路径，请使用 DSH 桌面版或网络链接。')}); return; }
            const input = window.document.createElement('input'); input.type = 'file'; input.style.display = 'none';
            const finish = value => { if (!filePickers.has(message.requestId)) return; filePickers.delete(message.requestId); input.remove(); replyFile(value); };
            filePickers.set(message.requestId,finish);
            input.addEventListener('cancel',() => finish({cancelled:true}),{once:true});
            input.addEventListener('change',() => {
              const file = input.files?.[0]; if (!file) { finish({cancelled:true}); return; }
              try {
                const path = bridge.pathFor(file);
                if (typeof path !== 'string' || !/^(?:[A-Za-z]:[\\/]|\\\\[^\\]|\/)/.test(path) || /^[A-Za-z]:[\\/]fakepath[\\/]/i.test(path) || /[\x00-\x1f]/.test(path) || path.length > 4000) throw new Error('invalid path');
                finish({path,size:file.size});
              } catch { finish({error:(isEnglish() ? "Could not get the full path. Select the file again." : '无法获取所选文件的原始完整路径，请重新选择文件。')}); }
            },{once:true});
            window.document.body.append(input);
            try { input.click(); } catch { finish({error:(isEnglish() ? "Could not open the file picker. Try again." : '无法打开宿主文件选择器，请重试。')}); }
            return;
          }

          if (message?.type === 'industry-research:hide-session') {
            if (reference.current?.taskId === message.taskId && reference.current?.requestId === message.requestId || pending.current?.taskId === message.taskId && pending.current?.requestId === message.requestId) { revision.current++; discardPending(); release(); setConversation(null); }
            return;
          }
          const repair = message?.type === 'industry-research:repair';
          if (repair && message.taskId !== message.requestId) return;
          if ((!repair && message?.type !== 'industry-research:embed-session') || !/^[a-f0-9-]{36}$/.test(message.taskId ?? '') || typeof message.requestId !== 'string' || message.requestId.length > 100) return;
          const turn = ++revision.current; discardPending(); const lease = { taskId: message.taskId, requestId: message.requestId, value: null, released: false }; pending.current = lease;
          const reply = value => event.source.postMessage({ type: 'industry-research:session-result', requestId: message.requestId, ...value }, status.url);
          let acquired, submitted = false;
          try {
            const response = repair ? await fetch('/industry-research/repair', {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench-Repair': '1' },
              body: JSON.stringify({requestId:message.requestId,openOnly:message.openOnly,area:message.area,message:message.message,reportTaskId:message.reportTaskId}),
            }) : await fetch(`/industry-research/session?taskId=${encodeURIComponent(message.taskId)}`);
            const binding = await response.json();
            if (disposed || turn !== revision.current) return;
            if (response.ok && repair && ['settings','retry'].includes(binding.action)) {
              pending.current = null;
              reply({ok:true,action:binding.action});
              return;
            }
            const expected = repair ? message.reportTaskId : message.taskId;
            const original = expected && binding.taskId === expected && !binding.repair;
            if (!response.ok || !(original || (repair && !expected && binding.repair)) || !binding.sessionId) throw new Error(binding.error ?? (isEnglish() ? "Invalid session" : '会话绑定无效'));
            submitted = repair && !message.openOnly && (original ? 'report' : 'helper');
            // Embedded sessions need to opt in to transcript delivery on DSH 0.3.
            acquired = hostContext.sessions.retain(binding.sessionId, { source: 'industry-research', facets: { conversation: true } }); lease.value = acquired; await acquired.ready;
            if (disposed || turn !== revision.current) { disposeLease(lease); return; }
            release(); pending.current = null; reference.current = lease;
            if (!binding.repair) lastTask = binding.taskId;
            setConversation({ ...binding, taskId:binding.taskId ?? message.taskId, reference: acquired }); reply({ ok: true });
          } catch (error) { disposeLease(lease); if (!disposed && turn === revision.current) { pending.current = null; reply({ ok: false, error: submitted === 'report' ? (isEnglish() ? "Request submitted. Open the original task's AI chat." : '请求已提交，请打开原任务的 AI 会话详情。') : submitted ? (isEnglish() ? "Request submitted. Open Get AI help in DSH." : '请求已提交，请从 DSH 工作区打开「让AI修复问题」。') : error.message }); } }
        };
        window.addEventListener('message', receive);
        return () => { disposed = true; for (const finish of [...filePickers.values()]) finish({cancelled:true}); revision.current++; discardPending(); release(); window.removeEventListener('message', receive); };
      }, [status.state, status.url]);
      React.useEffect(() => {
        const sync = () => { setLanguage(language()); sendLocale(); };
        const dispose = hostContext.locale?.subscribe(sync);
        if (dispose) sync();
        return dispose;
      }, [status.state, status.url]);
      React.useEffect(() => {
        if (!conversation || conversation.repair) return;
        let disposed = false, sequence = 0, applied = 0;
        const timer = setInterval(async () => {
          const request = ++sequence;
          try { const r = await fetch(`/industry-research/session?taskId=${conversation.taskId}`), next = await r.json(); if (disposed || !r.ok || request <= applied) return; applied = request; setConversation(current => current?.taskId === next.taskId ? { ...current, modelError: next.modelError, reportReady: next.reportReady, publicationStatus: next.publicationStatus, publicationUrl: next.publicationUrl, status: next.status, retrying: next.retrying, runCount: next.runCount } : current); } catch {}
        }, 2000);
        return () => { disposed = true; clearInterval(timer); };
      }, [conversation?.taskId]);
      if (status.state !== 'ready') {
        const english=isEnglish();
        const message=status.isolated && english
          ? (status.workspace?'Could not connect to the DSH workspace. Try reconnecting.':'News Tracker could not start. Check the plugin logs and reconnect.')
          : status.message;
        return h('div', { style: { padding: 32 }, role: status.state === 'error' ? 'alert' : 'status' },
          h('p', null, status.state === 'error' ? (english ? `Connection failed: ${message}` : `调研服务连接失败：${message}`) : (english ? `Starting ${productName}…` : `正在启动${productName}…`)),
          status.incident && h('p', {style:{userSelect:'text'}}, english ? 'Share this diagnostic ID when reporting the issue ' : '反馈问题时请附上诊断编号 ', h('code',null,status.incident)),
          status.state === 'error' && h('button', { onClick: () => { frameSource.current = null; setStartupAttempt(value => value + 1); } }, (english ? `Reconnect ${productName}` : `重新连接${productName}`)));
      }
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(status.url)) return h('div', null, (isEnglish() ? "Invalid service URL" : '调研服务地址无效'));
      if (!frameSource.current) frameSource.current = `${status.url}/?embed=dsh&hostOrigin=${encodeURIComponent(window.location.protocol === 'dsh-app:' ? 'dsh-app://app' : window.location.origin)}&lang=${language()}${lastTask ? `#${lastTask}` : ''}`;
      const button = (label, onClick, selected, disabled = false) => h('button', { onClick, disabled, 'aria-current': selected ? 'page' : undefined }, label);
      const backButton = conversation && h('button', { className:'rw-back', type:'button', onClick: () => {
        if (!conversation.repair) return showWorkbench('');
        release();
        setConversation(null);
      } }, h('span', { 'aria-hidden':true }, '←'), (isEnglish() ? "Back" : '返回'));
      const stateLabel = conversation?.retrying ? (isEnglish() ? "Retrying research" : '重新调研中') : conversation?.publicationStatus === 'awaiting_authorization' ? (isEnglish() ? "Awaiting authorization" : '待飞书授权') : conversation?.publicationStatus === 'published' ? (isEnglish() ? "Saved to Feishu" : '已保存飞书') : conversation?.publicationStatus === 'publishing' ? (isEnglish() ? "Saving to Feishu" : '正在保存飞书') : conversation?.publicationStatus === 'failed' ? (isEnglish() ? "Pending save" : '飞书保存待处理') : conversation?.reportReady ? (isEnglish() ? "Report ready" : '报告已生成') : conversation?.status === 'failed' ? (isEnglish() ? "Research failed" : '调研失败') : conversation?.status === 'interrupted' ? (isEnglish() ? "Interrupted" : '已中断') : (isEnglish() ? "Researching" : '调研中');
      const created = conversation?.createdAt ? new Intl.DateTimeFormat((isEnglish() ? 'en-US' : 'zh-CN'), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai', hour12: false }).format(new Date(conversation.createdAt)) : '';
      return h('div', { style: { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0, overflow: 'hidden' } },
        !conversation && renderSlot?.(updateSlot, { frame, frameOrigin: status.url }),
        h('iframe', { key: status.version, title: productName, onLoad: sendLocale, ref: frame, src: frameSource.current, style: { width: '100%', height: '100%', minHeight: 400, border: 0, display: conversation ? 'none' : 'block', flex: 1 }, allow: 'clipboard-write' }),
        conversation && h('section', { className: 'rw-workspace', 'aria-label': (isEnglish() ? `${productName} chat` : `${productName}原生对话`), style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'auto' } },
          h('header', { className: 'rw-topbar' }, conversation.repair ? backButton : h('div', { className: 'rw-breadcrumb' }, (isEnglish() ? "Workspace" : '工作空间'), h('span', null, '/'), h('strong', null, productName), h('span', null, '/'), h('span', null, (isEnglish() ? "Research details" : '调研详情'))), h('span', { className: 'rw-host-label' }, (isEnglish() ? "DSH conversation" : 'DSH 原生会话'))),
          h('div', { className: 'rw-detail', style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
            h('header', null,
              !conversation.repair && backButton,
              conversation.repair ? h('h1', null, isEnglish() ? 'Get AI help' : conversation.direction) : h('div', { className: 'rw-heading-row' }, h('div', { className: 'rw-title' }, h('h1', null, (isEnglish() ? conversation.englishDirection ?? conversation.direction : conversation.direction) ?? (isEnglish() ? "Research details" : '调研详情')), h('small', { className: 'rw-badge', role: 'status' }, stateLabel)),
                conversation.cloudOnly ? (conversation.publicationUrl ? h('a', { className: 'rw-secondary', href: conversation.publicationUrl, target: '_blank', rel: 'noreferrer' }, (isEnglish() ? "Open report in Feishu" : '打开飞书报告')) : h('button', { className: 'rw-secondary', onClick: () => showWorkbench('') }, (isEnglish() ? `Back to ${productName}` : `返回${productName}`))) : h('button', { className: 'rw-secondary', onClick: () => showWorkbench(conversation.taskId, !['awaiting_authorization', 'published', 'publishing'].includes(conversation.publicationStatus)), disabled: !conversation.reportReady }, conversation.publicationStatus === 'awaiting_authorization' ? (isEnglish() ? "View QR code" : '查看授权二维码') : conversation.publicationStatus === 'published' ? (isEnglish() ? "View report" : '查看飞书报告') : conversation.publicationStatus === 'publishing' ? (isEnglish() ? "Save progress" : '查看保存进度') : (isEnglish() ? "Upload to Feishu" : '上传飞书'))),
              !conversation.repair && h('div', { className: 'rw-meta' }, h('span', null, created), h('span', null, isEnglish() && conversation.englishSources ? conversation.englishSources : conversation.sources === 'web' ? (isEnglish() ? "Web" : '全网') : conversation.sources ?? ''), h('span', null, (isEnglish() ? ((conversation.runCount ?? 1) === 1 ? '1 run' : conversation.runCount + ' runs') : `${conversation.runCount ?? 1} 次执行`))),
              conversation.modelError && h('p', { className: 'rw-model-error', role: 'alert' }, conversation.modelError)),
            !conversation.repair && !conversation.cloudOnly && h('nav', { className: 'rw-tabs', 'aria-label': (isEnglish() ? "Research views" : '调研详情视图') }, button((isEnglish() ? "Research report" : '调研报告'), () => showWorkbench(conversation.taskId)), button((isEnglish() ? "AI chat" : 'AI对话'), () => {}, true)),
            h('div', { className: 'rw-chat-card' }, h(SessionProvider, { session: conversation.reference }, renderSlot('industry-research.session', {}))))),
        h('link', { rel: 'stylesheet', href: '/industry-research/theme.css' })
      );
    }
    return {
      inject: ['slots', 'layout', 'sessions', 'uiSession', 'locale'],
      apply(ctx) {
        hostContext = ctx;
        ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({ name: 'plugins.detail.actions', id: 'dsh-industry-research-github', order: 40 }, GitHubAction));
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dsh-industry-research', children: { 'industry-research.session': { kind: 'single', scope: 'session' }, [updateSlot]: { kind: 'single', scope: 'root' } } }, Panel));
        ctx.slots.inject('industry-research.session', () => ctx.slots.register({ name: 'industry-research.session' }, ({ renderFactorySlot }) => renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })));
        ctx.inject?.(['slots', 'pluginNavigation', 'remote', 'remote.pluginManager', 'remoteAccess'], scope => {
          scope.remoteAccess.whenAccess('pluginManager/listVersions', () => scope.slots.inject(updateSlot, () =>
            scope.slots.register({ name: updateSlot }, ({ frame, frameOrigin }) => h(RegistryUpdateBridge, { scope, frame, frameOrigin }))));
        });
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-industry-research', label: ctx.locale ? panelTitle : panelTitle(), order: 50 }, SidebarIcon));
      },
    };
  },
};
window.__ModuleLoader__.load(client);
})();
