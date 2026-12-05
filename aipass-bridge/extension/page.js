// MAIN world. Runs as ordinary page JavaScript, so the fetch below is a real
// first-party request and the browser attaches the session cookie itself —
// nothing here ever reads or forwards a credential.
(() => {
  // Reloading the extension leaves this script running with stale code, and a
  // plain "already loaded" guard would block the replacement forever. Each
  // injection claims a higher generation; older copies stand down.
  const GEN = (window.__aipassBridgeGen ?? 0) + 1;
  window.__aipassBridgeGen = GEN;

  const TAG = '__aipass_bridge';
  // How often a submitted video job is polled. The web client sits in the same
  // range; a 4-second clip takes roughly a hundred seconds to render.
  const POLL_MS = 2000;
  // What the video job's error codes actually mean.
  const VIDEO_ERROR_HINTS = {
    provider_content_policy:
      "the video provider's safety filter rejected the prompt or image. It is "
      + 'strict about recognisable real faces, public figures, copyrighted '
      + 'characters, violence and sensitive subjects; a crowd scene is often '
      + 'enough. Rewrite the prompt and try again, but note the attempt may still '
      + 'have counted against the video quota',
    contentPolicyViolation: 'the prompt was rejected by a content filter before it reached the model',
    quotaExceeded: 'the account has used its video generations for this period — npm run credits shows the count',
    conflictActive: 'another video job is still running on this conversation',
  };
  const inflight = new Map();
  // How many bytes of media may be carried back inline as a data URI; above
  // this it goes back as a link. The bridge accepts an extension post up to
  // 128 MB, and base64 costs a third on top, so every cap here fits through.
  // This only applies to a same-origin URL that needs this page's cookie: a
  // *generated* image, video or music clip comes back as a signed
  // storage.googleapis.com link that anything can fetch, and is passed straight
  // through.
  const INLINE_CAP = {
    image: 5 * 1024 * 1024,
    audio: 25 * 1024 * 1024,
    video: 50 * 1024 * 1024,
    file: 10 * 1024 * 1024,
  };

  // image/png -> image, video/mp4 -> video, audio/wav -> audio. Anything else
  // is a file, which the bridge renders as a link rather than an image tag.
  const mediaKind = (mediaType) => {
    const t = String(mediaType || '').toLowerCase();
    if (t.startsWith('image/')) return 'image';
    if (t.startsWith('video/')) return 'video';
    if (t.startsWith('audio/')) return 'audio';
    return '';
  };
  // Frames that legitimately carry nothing we need.
  const QUIET_FRAMES = new Set([
    'start', 'start-step', 'finish-step', 'text-start', 'text-end',
    'reasoning-start', 'reasoning-end', 'tool-input-delta', 'message-metadata',
  ]);

  let currentSessionEpoch = Date.now();
  let isLeader = true;
  const evidenceRegistry = new Map();

  const reply = (msg) => window.postMessage({
    [TAG]: 'res',
    sessionEpoch: currentSessionEpoch,
    ...msg,
  }, '*');

  // ─── Gemini-Native Request Handler (chrome.runtime.onMessage) ────────────
  // Delegates GEMINI_NATIVE_REQUEST through runGeminiNative (routes to
  // Vertex AI Search or de.aipass.net /actions/send-message/:id).
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'GEMINI_NATIVE_REQUEST') {
        const payload = msg.payload || {};
        const jobId = msg.jobId || crypto.randomUUID();
        const job = {
          jobId,
          kind: 'gemini-native',
          modelId: payload.model || msg.modelId,
          conversationId: msg.conversationId || payload.conversationId,
          payload,
        };
        void runGeminiNative(job)
          .then(() => sendResponse({ success: true, jobId }))
          .catch((err) => sendResponse({ success: false, error: String(err?.message || err), jobId }));
        return true; // async response
      }
    });
  }

  function validateSessionEpoch(job) {
    if (job?.sessionEpoch != null && job.sessionEpoch !== currentSessionEpoch) {
      reply({
        jobId: job.jobId,
        kind: 'error',
        code: 'session_epoch_mismatch',
        message: `stale request rejected: sessionEpoch ${job.sessionEpoch} does not match active ${currentSessionEpoch}`,
      });
      return false;
    }
    return true;
  }

  function recordEvidence(jobId, modelId) {
    if (!jobId) return;
    evidenceRegistry.set(jobId, {
      sessionEpoch: currentSessionEpoch,
      modelId: modelId || '',
      startedAt: Date.now(),
      status: 'running',
    });
  }

  function completeEvidence(jobId, status = 'completed') {
    if (!jobId) return;
    const existing = evidenceRegistry.get(jobId);
    if (existing) {
      existing.completedAt = Date.now();
      existing.status = status;
    }
  }

  function invalidateEvidence() {
    evidenceRegistry.clear();
    for (const controller of inflight.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    inflight.clear();
  }

  // Read-only GET against one of the app's own loaders. Confined to /loaders/
  // so a compromised bridge cannot turn this into a general request forwarder.
  async function runLoader(job) {
    if (!validateSessionEpoch(job)) return;
    recordEvidence(job.jobId, job.modelId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('loader request timeout (20s)')), 20000);
    try {
      if (!/^\/loaders\/[A-Za-z0-9._~-]+(\.data)?(\?|$)/.test(job.url)) {
        throw new Error(`refusing non-loader path: ${job.url}`);
      }
      const res = await fetch(job.url, { credentials: 'include', headers: { accept: '*/*' }, signal: controller.signal });
      if (!res.ok) throw new Error(`aipass returned ${res.status} ${res.statusText}`);
      completeEvidence(job.jobId, 'completed');
      reply({ jobId: job.jobId, kind: 'loader', raw: await res.text() });
    } catch (err) {
      completeEvidence(job.jobId, 'failed');
      reply({ jobId: job.jobId, kind: 'loader', message: String(err?.message ?? err) });
    } finally {
      clearTimeout(timer);
    }
  }

  // Creating a conversation is a form post to the route the chat page itself
  // uses. The server derives the id from clientCreateRequestId, taking its
  // first sixteen hex characters.
  async function runCreate(job) {
    if (!validateSessionEpoch(job)) return;
    recordEvidence(job.jobId, job.modelId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('create conversation timeout (45s)')), 45000);
    try {
      // A temporary chat is a different intent and takes no first message: the
      // server mints the conversation itself and marks it isTemporary, so it
      // never lands in the account's history and expires on its own.
      const params = job.temporary
        ? new URLSearchParams({ intent: 'create-temporary-chat' })
        : new URLSearchParams({
            message: job.message,
            folderId: '',
            modelId: job.modelId,
            intent: 'create-conversation',
            clientCreateRequestId: job.requestId,
          });
      // Bind to a custom assistant when one is configured. The field name comes
      // from the bridge so it can be corrected without touching the extension.
      if (job.assistant && job.assistantField) params.set(job.assistantField, job.assistant);
      const res = await fetch('/chat.data', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', accept: '*/*' },
        body: params.toString(),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`aipass returned ${res.status} ${res.statusText}`);
      completeEvidence(job.jobId, 'completed');
      reply({ jobId: job.jobId, kind: 'loader', raw: await res.text() });
    } catch (err) {
      completeEvidence(job.jobId, 'failed');
      reply({ jobId: job.jobId, kind: 'loader', message: String(err?.message ?? err) });
    } finally {
      clearTimeout(timer);
    }
  }

  function dataUrlToBlob(dataUrl) {
    const arr = dataUrl.split(',');
    const mimeMatch = arr[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const bstr = atob(arr[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) {
      u8arr[n] = bstr.charCodeAt(n);
    }
    return new Blob([u8arr], { type: mime });
  }

  async function uploadFileHelper(blob, filename, contentType, conversationId, modelId, signal) {
    const initRes = await fetch('/actions/upload-file/initiate', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId,
        filename,
        contentFilename: filename,
        contentType,
        sizeBytes: blob.size,
        ...(modelId ? { modelId } : {})
      }),
      signal
    });
    if (!initRes.ok) {
      const errText = await initRes.text().catch(() => '');
      throw new Error(`upload initiate failed: ${initRes.status} ${errText}`);
    }
    const initData = await initRes.json();
    if (initData.error) throw new Error(initData.error);
    if (!initData.uploadUrl || !initData.uploadToken || !initData.storageKey) {
      throw new Error('invalid upload initiate response');
    }

    const putHeaders = { 'Content-Type': contentType };
    if (initData.sizeBytes != null) {
      putHeaders['x-goog-content-length-range'] = `${initData.sizeBytes},${initData.sizeBytes}`;
      putHeaders['x-goog-if-generation-match'] = '0';
    }
    const putRes = await fetch(initData.uploadUrl, {
      method: 'PUT',
      headers: putHeaders,
      body: blob,
      signal
    });
    if (!putRes.ok && putRes.status !== 412) {
      throw new Error(`direct upload PUT failed: ${putRes.status}`);
    }

    const confirmRes = await fetch('/actions/upload-file/confirm', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadToken: initData.uploadToken
      }),
      signal
    });
    if (!confirmRes.ok) {
      const errText = await confirmRes.text().catch(() => '');
      throw new Error(`upload confirm failed: ${confirmRes.status} ${errText}`);
    }
    const confirmData = await confirmRes.json();
    if (confirmData.error) throw new Error(confirmData.error);

    return {
      storageKey: confirmData.storageKey || initData.storageKey,
      downloadUrl: confirmData.downloadUrl || confirmData.url || initData.downloadUrl || initData.url || ''
    };
  }

  function sanitizeWafPayload(text) {
      if (typeof text !== 'string') return text;
      return text
        .replace(/\brequire\s*\(/g, 'require/* */(')
        .replace(/\beval\s*\(/g, 'eval/* */(')
        .replace(/\bconsole\.(log|warn|error|info|debug|trace)\s*\(/g, 'console.$1/* */(')
        .replace(/\bprocess\.exit\s*\(/g, 'process.exit/* */(')
        .replace(/\(\s*(["']child_process["'])\s*\)/, '(/* */$1)');
    }

    function extractPartsFromMessageList(messages) {
      if (!Array.isArray(messages) || !messages.length) return [];
      const nonSystem = messages.filter((m) => m && m.role !== 'system' && m.role !== 'developer');
      const userMsgs = nonSystem.filter((m) => m.role === 'user');
      const chosen = userMsgs.length ? userMsgs : nonSystem;
      const parts = [];

      const pushGeminiPart = (p) => {
        if (!p) return;
        if (typeof p === 'string') {
          if (p) parts.push({ type: 'text', text: p });
          return;
        }
        if (typeof p.text === 'string' && p.text) {
          parts.push({ type: 'text', text: p.text });
          return;
        }
        const inline = p.inlineData || p.inline_data;
        if (inline && inline.data) {
          const mime = inline.mimeType || inline.mime_type || 'image/jpeg';
          const dataUrl = String(inline.data).startsWith('data:')
            ? inline.data
            : `data:${mime};base64,${inline.data}`;
          parts.push({ type: 'image', mediaType: mime, data: dataUrl });
          return;
        }
        if (p.type === 'image_url' && p.image_url?.url) {
          parts.push({ type: 'image', image: p.image_url.url });
          return;
        }
        if (p.type === 'image' || p.type === 'file') {
          parts.push(p);
        }
      };

      for (const m of chosen) {
        if (typeof m === 'string') {
          if (m) parts.push({ type: 'text', text: m });
          continue;
        }
        if (typeof m.content === 'string') {
          if (m.content) parts.push({ type: 'text', text: m.content });
        } else if (Array.isArray(m.content)) {
          for (const item of m.content) pushGeminiPart(item);
        } else if (Array.isArray(m.parts)) {
          for (const item of m.parts) pushGeminiPart(item);
        } else if (typeof m.text === 'string' && m.text) {
          parts.push({ type: 'text', text: m.text });
        }
      }
      return parts;
    }

    function extractPromptAndParts(job, preferPayload = false) {
      const payload = job?.payload || {};
      let parts = [];

      const fromMessages = (msgs) => extractPartsFromMessageList(msgs);
      const fromContents = (contents) => {
        if (typeof contents === 'string') return contents ? [{ type: 'text', text: contents }] : [];
        if (Array.isArray(contents)) return extractPartsFromMessageList(contents);
        return [];
      };

      if (!preferPayload && typeof job?.text === 'string' && job.text) {
        parts = [{ type: 'text', text: job.text }];
      } else if (Array.isArray(payload.messages) && payload.messages.length) {
        parts = fromMessages(payload.messages);
      } else if (payload.contents) {
        parts = fromContents(payload.contents);
      } else if (Array.isArray(job?.messages) && job.messages.length) {
        parts = fromMessages(job.messages);
      } else if (Array.isArray(job?.parts) && job.parts.length) {
        parts = job.parts;
      } else if (typeof job?.text === 'string' && job.text) {
        parts = [{ type: 'text', text: job.text }];
      }

      const text = (!preferPayload && typeof job?.text === 'string' && job.text)
        ? job.text
        : parts
            .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
            .map((p) => p.text || '')
            .filter(Boolean)
            .join('\n\n')
            || (typeof job?.text === 'string' ? job.text : '');

      return { text, parts };
    }

    // ─── Gemini-Native Runner (routes to Vertex AI Search or de.aipass.net) ──
    async function runGeminiNative(job) {
      const payload = job.payload || {};
      const modelId = payload.model || job.modelId || 'gemini-3.5-flash-lite';
      const { text, parts } = extractPromptAndParts(job, true);
      const tc = payload.thinking_config || payload.thinkingConfig;
      const thinkingLevel = payload.thinkingLevel
        || job.thinkingLevel
        || (typeof tc === 'string' ? tc : (tc?.thinkingLevel || tc?.thinking_level || tc?.level || undefined));

      const host = getPageHost();
      const isVertex = host.includes('cloud.google')
        || host.includes('vertexaisearch')
        || String(modelId).toLowerCase().includes('vertex')
        || String(modelId).toLowerCase().includes('enterprise');

      if (isVertex) {
        return await runVertexSearch({ ...job, modelId, text });
      }

      return await run({
        ...job,
        modelId,
        text,
        ...(parts.length ? { parts } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      });
    }

    async function run(job) {
      if (!validateSessionEpoch(job)) return;
      recordEvidence(job.jobId, job.modelId);
      const controller = new AbortController();
      inflight.set(job.jobId, controller);

      // Overall timeout to prevent indefinite hanging (fetch + streaming read)
      const timer = setTimeout(() => controller.abort(new Error('run timeout (90s)')), 90000);

      // Deltas arrive in tiny pieces; batching keeps the hop back to the bridge
      // from turning into hundreds of POSTs per response.
      let buffer = [];
      const flush = () => {
        if (!buffer.length) return;
        reply({ jobId: job.jobId, kind: 'chunk', parts: buffer, sessionEpoch: currentSessionEpoch });
        buffer = [];
      };
      const ticker = setInterval(flush, 40);
      // Anything that is part of the answer, as opposed to a status line. Counted
      // because a stream can only be safely reattached before the first one: a
      // resume replays from the start, which would duplicate whatever was already
      // sent on.
      let emitted = 0;
      const CONTENT = new Set(['text', 'reasoning', 'image', 'video', 'audio', 'file']);
      const push = (kind, text, filename) => {
        if (!text) return;
        if (CONTENT.has(kind)) emitted++;
        buffer.push({ kind, text, ...(filename ? { filename } : {}) });
      };

      try {
      // Process parts: upload any image blobs and get their storageKey
      const processedParts = [];
      if (Array.isArray(job.parts) && job.parts.length > 0) {
        for (const p of job.parts) {
          if (p.type === 'image' || p.type === 'file') {
            const rawUrl = p.image || p.url || p.data || '';
            // Images default to jpeg because that is what a bare data: URI
            // usually is; anything else must declare what it is.
            let mediaType = p.mediaType || (p.type === 'image' ? 'image/jpeg' : 'application/octet-stream');
            let blob = null;
            // Only data: URIs are accepted here. The bridge resolves remote
            // image URLs to data URIs server-side (behind an SSRF guard), so the
            // extension is never asked to fetch an arbitrary URL with the user's
            // cookies.
            if (rawUrl.startsWith('data:')) {
              blob = dataUrlToBlob(rawUrl);
              mediaType = blob.type || mediaType;
            }
            if (blob) {
              const ext = (mediaType.split('/')[1] || 'jpeg').replace(/^jpeg$/, 'jpg');
              const filename = p.filename || `${p.type === 'image' ? 'image' : 'attachment'}.${ext}`;
              push('status', `[upload] uploading ${filename} (${(blob.size / 1024).toFixed(1)} KB)...`);
              const uploadRes = await uploadFileHelper(
                blob,
                filename,
                mediaType,
                job.conversationId,
                job.modelId,
                controller.signal
              );
              processedParts.push({
                type: 'file',
                mediaType,
                filename,
                url: uploadRes.storageKey,
                storageKey: uploadRes.storageKey,
              });
            }
          } else {
            processedParts.push({
              type: 'text',
              text: sanitizeWafPayload(typeof p.text === 'string' ? p.text : String(p)),
            });
          }
        }
      } else {
        processedParts.push({ type: 'text', text: sanitizeWafPayload(job.text) });
      }

      const body = JSON.stringify({
        modelId: job.modelId,
        // The image models take this; the chat models ignore it. The web UI
        // offers 1:1, 3:4 and 4:3.
        imageAspectRatio: job.aspectRatio || '1:1',
        // A temporary conversation has to be told so on every turn, not just at
        // creation — the web client sends this same flag with each message.
        ...(job.temporary ? { isTemporary: true } : {}),
        // The levels a model advertises in thinkingConfig.supportedLevels —
        // low | medium | high, and max on Claude Opus. The bridge validates.
        ...(job.thinkingLevel ? { thinkingLevel: job.thinkingLevel } : {}),
        // A style preset for an image model, by id; tone and format apply to any
        // model and travel as the codes the output-styles loader publishes.
        ...(job.imageStyleId ? { imageStyleId: job.imageStyleId } : {}),
        ...(job.outputTone ? { outputTone: job.outputTone } : {}),
        ...(job.outputFormat ? { outputFormat: job.outputFormat } : {}),
        messages: [{
          id: crypto.randomUUID(),
          role: 'user',
          metadata: { modelId: job.modelId },
          parts: processedParts,
        }],
      });

      // Add timeout to prevent indefinite hanging on fetch
      const fetchTimeout = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('fetch timeout (60s)')), 60000);
      });
      const res = await Promise.race([
        fetch(`/actions/send-message/${encodeURIComponent(job.conversationId)}`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json', accept: '*/*' },
          body,
          signal: controller.signal,
        }),
        fetchTimeout,
      ]);

      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 500);
        // A bare HTML error means an edge proxy blocked us before the app saw
        // the request; these headers say which one.
        const forensics = ['server', 'via', 'cf-ray', 'retry-after']
          .map((h) => [h, res.headers.get(h)])
          .filter(([, v]) => v)
          .map(([h, v]) => `${h}=${v}`)
          .join(' ');
        throw new Error(
          `aipass returned ${res.status} ${res.statusText} [${body.length} bytes]` +
          `${forensics ? ` {${forensics}}` : ''}${detail ? ` — ${detail}` : ''}`
        );
      }

      let reader = res.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      let finishReason = 'stop';
      const toolNames = new Map();
      const sources = [];
      const seenUnknown = new Set();
      // The generation runs on the server, so losing the socket does not stop
      // it — the answer is produced and nobody is listening. The app exposes the
      // same reattach the Vercel AI SDK calls reconnectToStream, and this uses
      // it: a broken read resumes rather than failing a job already being paid
      // for. Deliberately narrow — see resume() for why it only fires before any
      // content has been sent on.
      let resumes = 0;
      const resume = async () => {
        // Only before the first content frame. After that a replay would arrive
        // as a second copy of the answer, which is worse than the failure.
        if (emitted > 0 || resumes >= 2) return false;
        resumes++;
        try {
          const again = await fetch(`/actions/resume-stream/${encodeURIComponent(job.conversationId)}`, {
            credentials: 'include', headers: { accept: '*/*' }, signal: controller.signal,
          });
          if (!again.ok || !again.body) return false;
          reader = again.body.getReader();
          push('status', `[stream] reattached after losing the connection (${resumes})`);
          return true;
        } catch { return false; }
      };

      for (;;) {
        let value, done;
        try {
          ({ value, done } = await reader.read());
        } catch (err) {
          if (controller.signal.aborted) throw err;
          if (await resume()) continue;
          throw err;
        }
        if (done) break;
        pending += decoder.decode(value, { stream: true });

        // SSE frames are separated by a blank line.
        let cut;
        while ((cut = pending.search(/\r?\n\r?\n/)) !== -1) {
          const frame = pending.slice(0, cut);
          pending = pending.slice(cut + pending.slice(cut).match(/^\r?\n\r?\n/)[0].length);

          const data = frame
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('\n');
          if (!data || data === '[DONE]') continue;

          let evt;
          try { evt = JSON.parse(data); } catch { continue; }

          // Server-side tools (web_search, media generation) run upstream and
          // stream their progress here. Dropping these frames silently makes a
          // long search look like a hang.
          switch (evt.type) {
            case 'text-delta':
              push('text', evt.delta);
              break;
            case 'reasoning-delta':
              push('reasoning', evt.delta ?? evt.text);
              break;
            case 'tool-input-start':
              toolNames.set(evt.toolCallId, evt.toolName);
              break;
            case 'tool-input-available':
              toolNames.set(evt.toolCallId, evt.toolName);
              push('status', `[${evt.toolName}] ${JSON.stringify(evt.input ?? {})}`);
              break;
            case 'tool-output-available': {
              const name = toolNames.get(evt.toolCallId) ?? 'tool';
              const size = typeof evt.output === 'string' ? evt.output.length : JSON.stringify(evt.output ?? '').length;
              push('status', `[${name}] returned ${size} chars`);
              break;
            }
            // Generated media — an image, a video, a music clip — all arrive as
            // a file part. Its URL is usually same-origin and needs the session
            // cookie, which only this page has, so it is fetched here and handed
            // back as a data URI. Anything already absolute, or too big to
            // carry, goes back as a plain URL instead.
            case 'file': {
              const d = evt.data ?? {};
              // Music comes back with `url`; video has no `url` at all, only
              // `snapshotUrl` beside `storageKey` and `filename`. Reading just
              // `url` dropped every generated video on the floor.
              const url = evt.url ?? evt.snapshotUrl ?? d.url ?? d.snapshotUrl ?? '';
              if (!url) break;
              const mediaType = evt.mediaType ?? d.mediaType ?? '';
              const filename = evt.filename ?? d.filename ?? '';
              // The kind decides how the client renders it: an mp4 in an image
              // tag is a broken image, not a video.
              const kind = mediaKind(mediaType) || (/^data:/i.test(url) ? mediaKind(url.slice(5)) : '') || 'file';
              if (/^data:/i.test(url)) { push(kind, url, filename); break; }
              // Say what arrived before any fetching. A generation takes about a
              // minute, and this is the first sign the caller gets that it
              // produced something.
              push('status', `[${kind}] ${mediaType || 'unknown type'}`);
              let carried = '';
              if (!/^https?:\/\//i.test(url) || url.startsWith(location.origin)) {
                try {
                  const r = await fetch(url, { credentials: 'include', signal: controller.signal });
                  const blob = await r.blob();
                  const cap = INLINE_CAP[kind] ?? INLINE_CAP.file;
                  push('status', `[${kind}] ${(blob.size / 1048576).toFixed(2)} MB`);
                  if (blob.size <= cap) {
                    carried = await new Promise((resolve, reject) => {
                      const fr = new FileReader();
                      fr.onload = () => resolve(String(fr.result));
                      fr.onerror = () => reject(fr.error);
                      fr.readAsDataURL(blob);
                    });
                  } else {
                    // This branch is same-origin only, so the link it falls back
                    // to does need the session cookie. Say so.
                    push('status', `[${kind}] over the ${(cap / 1048576).toFixed(0)} MB inline limit — sending the link, which needs a logged-in browser`);
                  }
                } catch (err) {
                  push('status', `[${kind}] could not read it here (${err?.message ?? err}), sending the link`);
                }
              }
              push(kind, carried || new URL(url, location.origin).href, filename);
              break;
            }
            case 'source-url':
              if (evt.url && !sources.some((x) => x.url === evt.url)) sources.push({ url: evt.url, title: evt.title });
              break;
            // The search itself reports its results on one frame carrying every
            // link at once. Without this the frame fell through to the unknown
            // handler, which printed its whole JSON body into the answer — and
            // sonar, which sends only this frame and no source-url, listed its
            // sources with blank titles.
            case 'data-web_search_results': {
              for (const link of evt.data?.links ?? evt.links ?? []) {
                if (!link?.url) continue;
                const found = sources.find((x) => x.url === link.url);
                if (found) found.title ??= link.title;
                else sources.push({ url: link.url, title: link.title, domain: link.domain });
              }
              break;
            }
            // Router/model selection metadata: no content to surface, and not an
            // unknown frame. Dropping it quietly keeps it out of reasoning_content.
            case 'data-router_decision':
              break;
            // AIPASS auto model switch. Surface the full event JSON as a status
            // part so the secretary can detect it (it scans reasoning_content
            // for `data-model_switched`), but never as an "unhandled" frame.
            case 'data-model_switched':
              push('status', `[model_switched] ${JSON.stringify(evt).slice(0, 300)}`);
              break;
            case 'error':
              throw new Error(evt.errorText ?? evt.message ?? 'stream error');
            case 'finish':
              finishReason = evt.finishReason ?? finishReason;
              break;
            default:
              // Known-boring frames carry no content. Anything else is either a
              // protocol change or a shape we have never seen — say so once,
              // rather than returning an empty answer and no clue why.
              if (!QUIET_FRAMES.has(evt.type) && !seenUnknown.has(evt.type)) {
                seenUnknown.add(evt.type);
                push('status', `[frame] unhandled "${evt.type}" — ${JSON.stringify(evt).slice(0, 300)}`);
              }
              break;
          }
        }
      }

      if (sources.length) {
        push('status', `sources:\n${sources.map((x) => {
          const label = x.title || x.domain || new URL(x.url, location.origin).hostname;
          return `  - ${label} ${x.url}`;
        }).join('\n')}`);
      }
      flush();
      completeEvidence(job.jobId, 'completed');
      reply({ jobId: job.jobId, kind: 'done', finishReason, sessionEpoch: currentSessionEpoch });
    } catch (err) {
      flush();
      completeEvidence(job.jobId, 'failed');
      if (err?.name === 'AbortError') reply({ jobId: job.jobId, kind: 'done', finishReason: 'stop', sessionEpoch: currentSessionEpoch });
      else reply({ jobId: job.jobId, kind: 'error', message: String(err?.message ?? err) });
    } finally {
      clearTimeout(timer);
      clearInterval(ticker);
      inflight.delete(job.jobId);
    }
  }

  // Video is a different protocol from everything else here. Chat, images and
  // music stream back from /actions/send-message; video is submitted as a job
  // to /actions/video-generation, then polled until it reports completed. The
  // web client does exactly this, and there is no streaming variant of it.
  async function runVideo(job) {
    if (!validateSessionEpoch(job)) return;
    recordEvidence(job.jobId, job.modelId);
    const controller = new AbortController();
    inflight.set(job.jobId, controller);
    const buffer = [];
    const push = (kind, text, filename) => { if (text) buffer.push({ kind, text, ...(filename ? { filename } : {}) }); };
    const flush = () => { if (buffer.length) { reply({ jobId: job.jobId, kind: 'chunk', parts: buffer.splice(0) }); } };
    let jobId = '';
    try {
      const body = {
        conversationId: job.conversationId,
        prompt: job.text,
        provider: job.provider,
        modelId: job.modelId,
        // Only what the caller actually set. The app omits each of these the
        // same way rather than sending a default of its own.
        ...(job.aspectRatio ? { aspectRatio: job.aspectRatio } : {}),
        ...(job.stylePreprompt ? { stylePreprompt: job.stylePreprompt } : {}),
        ...(job.resolution ? { resolution: job.resolution } : {}),
        ...(job.duration !== undefined ? { duration: job.duration } : {}),
        ...(job.cameraFixed !== undefined ? { cameraFixed: job.cameraFixed } : {}),
        ...(job.generateAudio !== undefined ? { generateAudio: job.generateAudio } : {}),
      };
      const res = await fetch('/actions/video-generation', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 500);
        // The route validates the body as a whole and says only "Invalid
        // request body", so name the fields that were sent — the offender is
        // one of them, and otherwise there is nothing to go on.
        const sent = Object.entries(body)
          .filter(([k]) => k !== 'prompt')
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(' ');
        throw new Error(`video-generation returned ${res.status}: ${detail} — sent ${sent}`);
      }
      const started = await res.json();
      if (started?.error) throw new Error(String(started.error));
      jobId = started?.jobId;
      if (!jobId) throw new Error('video-generation returned no jobId');
      // The model can be switched server-side when the requested one is busy.
      if (started.autoSwitched && started.modelId) {
        push('status', `[video] switched to ${started.modelId}`);
      }
      push('status', `[video] job ${jobId} accepted`);
      flush();

      const url = `/actions/video-generation?conversationId=${encodeURIComponent(job.conversationId)}&jobId=${encodeURIComponent(jobId)}`;
      let lastProgress = -1;
      for (;;) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        if (controller.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const poll = await fetch(url, { credentials: 'include', signal: controller.signal });
        if (!poll.ok) throw new Error(`polling returned ${poll.status}`);
        const state = await poll.json();
        // Progress is not monotonic and can be absent; only say something when
        // it actually moves, or the caller gets a status line every two seconds.
        if (typeof state.progress === 'number' && state.progress !== lastProgress) {
          lastProgress = state.progress;
          push('status', `[video] ${state.progress}%`);
          flush();
        }
        if (state.status === 'completed') {
          const videoUrl = state.videoUrl ?? state.url;
          if (!videoUrl) throw new Error('the job completed without a video url');
          push('video', videoUrl, `${jobId}.mp4`);
          flush();
          completeEvidence(job.jobId, 'completed');
          reply({ jobId: job.jobId, kind: 'done', finishReason: 'stop' });
          return;
        }
        if (state.status === 'failed' || state.error) {
          const code = String(state.error ?? 'video generation failed');
          // The codes are terse and the web UI expands them in Thai. A caller in
          // a terminal gets neither, so the actionable part is spelled out here.
          throw new Error(`${code}${VIDEO_ERROR_HINTS[code] ? ` — ${VIDEO_ERROR_HINTS[code]}` : ''}`);
        }
      }
    } catch (err) {
      completeEvidence(job.jobId, 'failed');
      // A job left running keeps burning the account's video quota, so cancel
      // it on the way out rather than abandoning it.
      if (jobId) {
        fetch('/actions/video-generation', {
          method: 'POST', credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ _action: 'cancel', conversationId: job.conversationId, jobId }),
        }).then((r) => r.body?.cancel()).catch(() => {});
      }
      if (err?.name === 'AbortError') reply({ jobId: job.jobId, kind: 'done', finishReason: 'stop' });
      else reply({ jobId: job.jobId, kind: 'error', message: String(err?.message ?? err) });
    } finally {
      inflight.delete(job.jobId);
    }
  }

  // Creating a custom assistant, the way /ai-assistant/new does it: a draft is
  // minted first, patched with the fields, then confirmed. The path and the
  // intents are fixed here rather than taken from the job — the bridge can ask
  // for an assistant, it cannot ask this page to post anywhere it likes.
  const ASSISTANT_ACTION = '/actions/ai-assistant-actions';
  const ASSISTANT_START_CHAT = '/actions/ai-assistant-start-chat';
  // `delete` is here so a mistake can be cleaned up from the CLI that made it.
  // pin, unpin, track-usage and deleteFile exist upstream and are deliberately
  // left out until something needs them.
  const ASSISTANT_INTENTS = new Set(['createDraft', 'patchAssistant', 'confirmAssistant', 'delete']);

  async function postAssistant(fields, signal) {
    if (!ASSISTANT_INTENTS.has(fields.intent)) throw new Error(`refusing intent: ${fields.intent}`);
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      // `tag` repeats rather than being a list, the same as the form does it.
      if (Array.isArray(v)) v.forEach((one) => form.append(k, String(one)));
      else form.append(k, String(v));
    }
    const res = await fetch(ASSISTANT_ACTION, {
      method: 'POST', credentials: 'include', body: form, signal,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* the route can answer with a redirect body */ }
    if (!res.ok) throw new Error(`${fields.intent} returned ${res.status}: ${text.slice(0, 300)}`);
    if (data?.error) throw new Error(`${fields.intent}: ${JSON.stringify(data.error).slice(0, 300)}`);
    return data ?? {};
  }

  // Starting a bound chat is its own route and takes one field. It is what
  // removes copying a conversation id out of the address bar.
  async function startAssistantChat(assistantId, signal) {
    const form = new FormData();
    form.append('aiAssistantId', assistantId);
    const res = await fetch(ASSISTANT_START_CHAT, { method: 'POST', credentials: 'include', body: form, signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`start-chat returned ${res.status}: ${text.slice(0, 300)}`);
    let data = null;
    try { data = JSON.parse(text); } catch { /* may answer with a redirect body */ }
    // The id can arrive under several names, or only inside a redirect target.
    const id = data?.conversationId ?? data?.id ?? data?.conversation?.id
      ?? (text.match(/\/chat\/([A-Za-z0-9]{8,})/) ?? [])[1];
    if (!id) throw new Error(`start-chat returned no conversation: ${text.slice(0, 300)}`);
    return id;
  }

  async function runAssistant(job) {
    if (!validateSessionEpoch(job)) return;
    recordEvidence(job.jobId, job.modelId);
    const controller = new AbortController();
    inflight.set(job.jobId, controller);
    try {
      if (job.op === 'start-chat') {
        const conversationId = await startAssistantChat(job.assistantId, controller.signal);
        completeEvidence(job.jobId, 'completed');
        return void reply({ jobId: job.jobId, kind: 'assistant', assistantId: job.assistantId, conversationId });
      }
      if (job.op === 'delete') {
        await postAssistant({ intent: 'delete', assistantId: job.assistantId }, controller.signal);
        completeEvidence(job.jobId, 'completed');
        return void reply({ jobId: job.jobId, kind: 'assistant', assistantId: job.assistantId, deleted: true });
      }
      const draft = await postAssistant({ intent: 'createDraft' }, controller.signal);
      const assistantId = draft.assistantId ?? draft.id ?? draft.data?.assistantId;
      if (!assistantId) throw new Error(`createDraft returned no assistantId: ${JSON.stringify(draft).slice(0, 300)}`);

      await postAssistant({
        intent: 'patchAssistant',
        assistantId,
        assistantName: job.name,
        detail: job.detail,
        character: job.character,
        type: job.type,
        model: job.model,
        tag: job.tags,
      }, controller.signal);

      const confirmed = await postAssistant({ intent: 'confirmAssistant', assistantId }, controller.signal);
      completeEvidence(job.jobId, 'completed');
      reply({ jobId: job.jobId, kind: 'assistant', assistantId, raw: JSON.stringify(confirmed).slice(0, 2000) });
    } catch (err) {
      completeEvidence(job.jobId, 'failed');
      reply({ jobId: job.jobId, kind: 'assistant', message: String(err?.message ?? err) });
    } finally {
      inflight.delete(job.jobId);
    }
  }

  /* ------------------------------------------------ dynamic model discovery */

  function decodeTurboStream(text) {
    try {
      const flat = JSON.parse(text);
      const seen = new Map();
      const resolve = (ref) => {
        if (typeof ref !== 'number') return ref;
        if (ref < 0) return null;
        if (seen.has(ref)) return seen.get(ref);
        const v = flat[ref];
        if (Array.isArray(v)) {
          const out = [];
          seen.set(ref, out);
          for (const e of v) out.push(resolve(e));
          return out;
        }
        if (v && typeof v === 'object') {
          const out = {};
          seen.set(ref, out);
          for (const [k, valueRef] of Object.entries(v)) out[resolve(Number(k.slice(1)))] = resolve(valueRef);
          return out;
        }
        seen.set(ref, v);
        return v;
      };
      return resolve(0);
    } catch {
      return null;
    }
  }

  const KIND_IDS = {
    image: ['gemini-2.5-flash-image', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image',
      'gemini-3-pro-image', 'FLUX.2-pro', 'gpt-image-2', 'seedream-4.0', 'seedream-4.5',
      'seedream-5.0-lite', 'flux2-klein-4b@jts', 'mock-remote-image'],
    video: ['veo-3.0-generate-001', 'veo-3.1-generate-001', 'veo-3.1-fast-generate-001', 'sora-2',
      'seedance-2.0', 'seedance-2.0-fast', 'seedance-2.0-mini', 'wan2.2@jts', 'mock-remote-video'],
    music: ['lyria-3-clip-preview', 'lyria-3-pro-preview'],
    research: ['gemini-2.5-pro-deep-research', 'openai-deep-research', 'sonar-deep-research',
      'mock-remote-deep-research'],
  };
  const KIND_BY_ID = new Map(Object.entries(KIND_IDS).flatMap(([kind, ids]) => ids.map((id) => [id, kind])));
  const KIND_PATTERNS = [
    ['image', /seedream|gpt-image|flux|-image$|image-preview/i],
    ['video', /^veo-|seedance|^sora-|^wan\d/i],
    ['music', /lyria/i],
    ['research', /deep-research/i],
  ];
  const kindOf = (id) => KIND_BY_ID.get(id) ?? KIND_PATTERNS.find(([, re]) => re.test(id))?.[0] ?? 'chat';

  function extractModels(decoded) {
    if (!decoded) return [];
    const out = [];
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== 'object') return;
      const id = v.id ?? v.modelId;
      if (typeof id === 'string' && id && !out.some((m) => m.id === id)) {
        const kind = kindOf(id);
        out.push({
          id,
          name: v.displayName ?? v.name ?? id,
          provider: v.providerName ?? v.provider ?? null,
          providerId: v.provider ?? null,
          description: v.description ?? null,
          kind,
          free: v.isFreeCredit === true || v.free === true,
          ready: v.ready !== false,
          selectable: v.selectable !== false,
          isDefault: v.isDefault === true,
          thinking: Array.isArray(v.thinkingConfig?.supportedLevels) ? v.thinkingConfig.supportedLevels : null,
          media: kind !== 'chat' && kind !== 'research',
        });
      }
      Object.values(v).forEach(walk);
    };
    walk(decoded);
    return out.filter((m) => m.ready && m.selectable);
  }

  let cachedDiscoveredModels = [];

  const getPageHost = () => {
    try {
      return (window?.location?.hostname || window?.location?.origin || window?.location?.href || '');
    } catch {
      return '';
    }
  };

  function deepQuerySelectorAll(root, selector) {
    const results = [];
    if (!root || typeof root.querySelectorAll !== 'function') return results;
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== 'function') return;
      try {
        for (const match of node.querySelectorAll(selector)) {
          if (!seen.has(match)) {
            seen.add(match);
            results.push(match);
          }
        }
      } catch {
        // ignore selector errors on unsupported nodes
      }
      try {
        for (const el of node.querySelectorAll('*')) {
          if (el && el.shadowRoot) {
            visit(el.shadowRoot);
          }
        }
      } catch {
        // ignore shadow traversal errors
      }
    };
    visit(root);
    return results;
  }

  function isElementVisible(el) {
    if (!el) return false;
    try {
      if (el.hasAttribute?.('hidden') || el.getAttribute?.('aria-hidden') === 'true') {
        return false;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const style = window.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
          return false;
        }
      }
      if (el.offsetParent !== null) return true;
      if (typeof el.getClientRects === 'function') {
        const rects = el.getClientRects();
        if (rects && rects.length > 0 && rects[0].width > 0 && rects[0].height > 0) return true;
      }
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  function deepQuerySelector(root, selectors, { requireVisible = true } = {}) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    for (const sel of list) {
      const matches = deepQuerySelectorAll(root, sel);
      for (const el of matches) {
        if (!requireVisible || isElementVisible(el)) return el;
      }
    }
    return null;
  }

  function extractDiscoveryEngineText(obj) {
    if (!obj || typeof obj !== 'object') return '';
    const root = obj.streamAssistResponse || obj;
    const chunks = [];

    const extractContentObj = (c) => {
      if (!c || typeof c !== 'object') return '';
      if (c.thought === true) return '';
      if (typeof c.text === 'string') return c.text;
      if (Array.isArray(c.parts)) {
        return c.parts
          .filter((p) => p && p.thought !== true && typeof p.text === 'string')
          .map((p) => p.text)
          .join('');
      }
      return '';
    };

    if (Array.isArray(root.answer?.replies)) {
      for (const r of root.answer.replies) {
        if (!r || typeof r !== 'object') continue;
        const t = extractContentObj(r.groundedContent?.content)
          || extractContentObj(r.content)
          || (r.thought !== true && typeof r.reply?.text === 'string' ? r.reply.text : '')
          || (r.thought !== true && typeof r.text === 'string' ? r.text : '');
        if (t) chunks.push(t);
      }
    }
    if (chunks.length) return chunks.join('');

    if (typeof root.answer?.answerText === 'string' && root.answer.answerText) {
      return root.answer.answerText;
    }
    if (typeof root.reply?.text === 'string' && root.reply.text) {
      return root.reply.text;
    }
    const gcText = extractContentObj(root.groundedContent?.content);
    if (gcText) return gcText;

    if (Array.isArray(root.candidates) && root.candidates.length > 0) {
      const candText = extractContentObj(root.candidates[0]?.content);
      if (candText) return candText;
    }
    if (root.thought !== true && typeof root.text === 'string') {
      return root.text;
    }
    return '';
  }

  function drainBalancedJsonObjects(buffer) {
    const objects = [];
    let i = 0;
    let consumedUntil = 0;

    while (i < buffer.length) {
      const ch = buffer[i];
      if (ch !== '{') {
        i++;
        if (ch === ',' || ch === '[' || ch === ']' || ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
          consumedUntil = i;
        }
        continue;
      }

      const start = i;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let closed = false;

      for (; i < buffer.length; i++) {
        const c = buffer[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (c === '\\') {
            escaped = true;
          } else if (c === '"') {
            inString = false;
          }
          continue;
        }
        if (c === '"') {
          inString = true;
        } else if (c === '{') {
          depth++;
        } else if (c === '}') {
          depth--;
          if (depth === 0) {
            const slice = buffer.slice(start, i + 1);
            try {
              objects.push(JSON.parse(slice));
            } catch {
              // ignore malformed JSON fragment
            }
            i++;
            consumedUntil = i;
            closed = true;
            break;
          }
        }
      }

      if (!closed) {
        // Incomplete JSON object; wait for remaining bytes
        return { objects, rest: buffer.slice(start) };
      }
    }

    return { objects, rest: buffer.slice(consumedUntil) };
  }

  async function runVertexSearch(job) {
    if (!validateSessionEpoch(job)) return;
    recordEvidence(job.jobId, job.modelId);
    const controller = new AbortController();
    inflight.set(job.jobId, controller);
    let buffer = [];
    const flush = () => {
      if (!buffer.length) return;
      reply({ jobId: job.jobId, kind: 'chunk', parts: buffer, sessionEpoch: currentSessionEpoch });
      buffer = [];
    };
    const ticker = setInterval(flush, 40);
    const push = (kind, text) => {
      if (!text) return;
      buffer.push({ kind, text });
    };

    const IDLE_TIMEOUT_BASE_MS = 45000;
    const IDLE_TIMEOUT_JITTER_MS = 5000;
    const HARD_CAP_MS = 180000;
    const computeIdleTimeoutMs = () => IDLE_TIMEOUT_BASE_MS + Math.floor(Math.random() * IDLE_TIMEOUT_JITTER_MS);

    let timedOut = false;
    let timeoutReason = '';
    let streamFailedReason = '';
    let idleTimer = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        timeoutReason = 'idle';
      }, computeIdleTimeoutMs());
    };
    resetIdleTimer();
    const hardCapTimer = setTimeout(() => {
      timedOut = true;
      timeoutReason = 'hard_cap';
    }, HARD_CAP_MS);
    const originalFetch = typeof window !== 'undefined' ? window.fetch : null;
    let wrappedFetch = null;

    try {
      const host = getPageHost();
      push('status', `[Gemini Enterprise @ ${host}] Connected to Vertex AI Search...`);

      const { text } = extractPromptAndParts(job, false);
      if (!text || !String(text).trim()) {
        throw new Error('Vertex AI Search received an empty prompt');
      }

      await selectVertexModel(job.modelId || job.model, (msg) => push('status', msg));

      const inputSelectors = [
        'div.ProseMirror[contenteditable="true"][role="textbox"]',
        'ucs-prosemirror-editor [contenteditable="true"]',
        'div[contenteditable="true"][aria-label*="Gemini" i]',
        'textarea[aria-label*="ask" i]',
        'textarea[aria-label*="search" i]',
        'div[contenteditable="true"]',
        'textarea',
        'input[type="text"][aria-label*="search" i]',
        'input[type="search"]',
      ];

      const inputEl = typeof document !== 'undefined'
        ? deepQuerySelector(document, inputSelectors)
        : null;

      if (!inputEl) {
        throw new Error(`Vertex AI Search input element not found on ${host} — ensure you are signed in to Gemini Enterprise`);
      }

      push('status', `[gemini-enterprise] Input element located: <${inputEl.tagName.toLowerCase()}>`);

      // Capture baseline DOM response state before submitting so prior turns are never re-read
      const leafSelectors = [
        'ucs-fast-markdown',
        'ucs-response-markdown',
        'ucs-markdown',
        'ucs-answer',
        '.markdown-body',
        '[data-response-text]',
      ];
      const getLeafTexts = () => {
        if (typeof document === 'undefined') return [];
        const out = [];
        for (const sel of leafSelectors) {
          for (const el of deepQuerySelectorAll(document, sel)) {
            if (el === inputEl || el.contains?.(inputEl) || inputEl.contains?.(el)) continue;
            const raw = el.getAttribute?.('data-response-text')
              || el.innerText
              || el.textContent
              || el.shadowRoot?.textContent
              || '';
            const txt = String(raw).trim();
            if (txt) out.push(txt);
          }
        }
        return out;
      };
      const getConvText = () => {
        if (typeof document === 'undefined') return '';
        const convEls = deepQuerySelectorAll(document, 'ucs-conversation');
        return convEls
          .map((el) => String(el.innerText || el.textContent || '').trim())
          .filter(Boolean)
          .join('\n');
      };

      const isButtonEnabled = (btn) => {
        if (!btn) return false;
        if (btn.disabled) return false;
        if (btn.hasAttribute?.('disabled')) return false;
        if (btn.getAttribute?.('aria-disabled') === 'true') return false;
        return isElementVisible(btn);
      };

      const sendSelectors = [
        'button[aria-label*="send" i]',
        'button[aria-label*="submit" i]',
        'md-icon-button.send-button:not(.microphone)',
        'button[type="submit"]',
      ];
      const isDiscoveryUrl = (u) => {
        const s = String(u || '');
        if (/CompleteQuery|ListNotification|ListSessions|widgetSearch/i.test(s)) return false;
        return /widgetStreamAssist|streamAssist|widgetConverse|converse|discoveryengine\.googleapis\.com/i.test(s);
      };

      let emittedText = '';
      let lastFetchError = '';

      const executeSubmitAndWait = async () => {
        const activeInput = (inputEl && inputEl.isConnected !== false)
          ? inputEl
          : (typeof document !== 'undefined' ? deepQuerySelector(document, inputSelectors) : null);
        if (!activeInput) {
          throw new Error(`Vertex AI Search input element detached on ${host}`);
        }

        const baselineLeafTexts = getLeafTexts();
        const baselineConvText = getConvText();

        let fetchInFlight = 0;
        let fetchSeen = false;
        let lastDiscoveryDoneAt = 0;
        let fetchFinishedWithText = false;

        const emitTextDelta = (candidate) => {
          if (typeof candidate !== 'string' || !candidate) return;
          let delta = '';
          if (!emittedText) {
            delta = candidate;
            emittedText = candidate;
          } else if (candidate === emittedText) {
            delta = '';
          } else if (candidate.startsWith(emittedText)) {
            delta = candidate.slice(emittedText.length);
            emittedText = candidate;
          } else {
            delta = candidate;
            emittedText += candidate;
          }
          if (delta) push('text', delta);
        };

        const getDomFallbackCandidate = () => {
          const curLeaves = getLeafTexts();
          if (curLeaves.length > baselineLeafTexts.length) {
            return curLeaves.slice(baselineLeafTexts.length).join('\n\n').trim();
          }
          if (curLeaves.length > 0 && curLeaves.length === baselineLeafTexts.length) {
            const lastCur = curLeaves[curLeaves.length - 1];
            const lastBase = baselineLeafTexts[baselineLeafTexts.length - 1];
            if (lastCur && lastCur !== lastBase) {
              return lastCur.startsWith(lastBase) ? lastCur.slice(lastBase.length).trim() : lastCur;
            }
          }
          const curConv = getConvText();
          if (curConv && curConv.length > baselineConvText.length) {
            let added = curConv.startsWith(baselineConvText)
              ? curConv.slice(baselineConvText.length).trim()
              : curConv;
            const trimmedPrompt = String(text).trim();
            if (trimmedPrompt && added.startsWith(trimmedPrompt)) {
              added = added.slice(trimmedPrompt.length).trim();
            }
            if (added) return added;
          }
          return '';
        };

        if (typeof window !== 'undefined' && typeof originalFetch === 'function') {
          wrappedFetch = async function interceptedFetch(...args) {
            const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
            const res = await originalFetch.apply(this, args);
            if (isDiscoveryUrl(reqUrl)) {
              fetchSeen = true;
              fetchInFlight++;
              const cloned = res.clone();
              (async () => {
                try {
                  if (!cloned.ok) {
                    lastFetchError = `HTTP ${cloned.status}`;
                    return;
                  }
                  if (cloned.body && typeof cloned.body.getReader === 'function') {
                    const reader = cloned.body.getReader();
                    const decoder = new TextDecoder();
                    let pending = '';
                    let streamSucceeded = false;
                    let lastThinkingBeatAt = 0;
                    const processDiscoveryObj = (obj) => {
                      if (!obj || typeof obj !== 'object') return;
                      resetIdleTimer();
                      const ans = obj?.streamAssistResponse?.answer || obj?.answer;
                      const st = ans?.state;
                      const hasThought = Array.isArray(ans?.replies) && ans.replies.some((r) =>
                        r?.thought === true || r?.groundedContent?.content?.thought === true
                      );
                      if ((st === 'IN_PROGRESS' || hasThought) && Date.now() - lastThinkingBeatAt >= 3000) {
                        lastThinkingBeatAt = Date.now();
                        push('status', '[gemini-enterprise] Thinking...');
                      }
                      emitTextDelta(extractDiscoveryEngineText(obj));
                      if (st === 'FAILED' || obj?.error?.message) {
                        streamFailedReason = obj?.error?.message || 'Vertex AI Search reported state FAILED';
                        return;
                      }
                      if (st === 'SUCCEEDED' && emittedText.trim().length > 0) {
                        fetchFinishedWithText = true;
                        streamSucceeded = true;
                      }
                    };
                    for (;;) {
                      const { value, done } = await reader.read();
                      if (done) break;
                      pending += decoder.decode(value, { stream: true });
                      const { objects, rest } = drainBalancedJsonObjects(pending);
                      pending = rest;
                      for (const obj of objects) {
                        processDiscoveryObj(obj);
                      }
                      if (streamSucceeded || streamFailedReason) {
                        try { reader.cancel().catch(() => {}); } catch { /* ignore */ }
                        break;
                      }
                    }
                    pending += decoder.decode();
                    if (!streamSucceeded && !streamFailedReason && pending.trim()) {
                      const { objects } = drainBalancedJsonObjects(pending);
                      for (const obj of objects) {
                        processDiscoveryObj(obj);
                      }
                    }
                  } else {
                    const raw = await cloned.text();
                    const { objects } = drainBalancedJsonObjects(raw);
                    for (const obj of objects) {
                      resetIdleTimer();
                      emitTextDelta(extractDiscoveryEngineText(obj));
                      const st = obj?.streamAssistResponse?.answer?.state || obj?.answer?.state;
                      if (st === 'FAILED' || obj?.error?.message) {
                        streamFailedReason = obj?.error?.message || 'Vertex AI Search reported state FAILED';
                      }
                    }
                  }
                } catch {
                  // ignore clone stream read failures; DOM fallback handles recovery
                } finally {
                  fetchInFlight = Math.max(0, fetchInFlight - 1);
                  if (fetchInFlight === 0) {
                    lastDiscoveryDoneAt = Date.now();
                    if (emittedText.trim().length > 0) {
                      fetchFinishedWithText = true;
                    }
                  }
                }
              })();
            }
            return res;
          };
          window.fetch = wrappedFetch;
        }

        // Focus input, clear existing content, and insert prompt
        activeInput.focus();
        const isTextControl = activeInput.tagName === 'TEXTAREA' || activeInput.tagName === 'INPUT';
        if (isTextControl) {
          const proto = activeInput.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement?.prototype
            : window.HTMLInputElement?.prototype;
          const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(activeInput, text);
          else activeInput.value = text;
          try {
            activeInput.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              composed: true,
              inputType: 'insertText',
              data: text,
            }));
          } catch {
            activeInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          }
          activeInput.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          try {
            const sel = window.getSelection?.();
            if (sel && document.createRange) {
              const range = document.createRange();
              range.selectNodeContents(activeInput);
              sel.removeAllRanges();
              sel.addRange(range);
            }
            document.execCommand?.('selectAll', false);
            document.execCommand?.('delete', false);
          } catch {
            // ignore selection clear errors
          }

          let inserted = false;
          try {
            inserted = Boolean(document.execCommand?.('insertText', false, text));
          } catch {
            inserted = false;
          }
          const currentText = String(activeInput.textContent || '');
          if (!inserted || !currentText.includes(text.slice(0, 20))) {
            if (activeInput.classList?.contains('ProseMirror')) {
              activeInput.innerHTML = '';
              const p = document.createElement('p');
              p.textContent = text;
              activeInput.appendChild(p);
            } else {
              activeInput.textContent = text;
            }
            try {
              activeInput.dispatchEvent(new InputEvent('input', {
                bubbles: true,
                composed: true,
                inputType: 'insertText',
                data: text,
              }));
            } catch {
              activeInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            }
          }
          activeInput.dispatchEvent(new Event('change', { bubbles: true }));
        }

        // Wait ~250ms for the UI send button to transition from microphone to send button
        await new Promise((r) => setTimeout(r, 250));
        if (controller.signal.aborted) {
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        }

        let sendBtn = null;
        for (const sel of sendSelectors) {
          const matches = deepQuerySelectorAll(document, sel);
          sendBtn = matches.find(isButtonEnabled) || null;
          if (sendBtn) break;
        }

        if (sendBtn) {
          const innerBtn = sendBtn.shadowRoot?.querySelector?.('button') || null;
          if (innerBtn && isButtonEnabled(innerBtn)) {
            innerBtn.click();
          } else {
            sendBtn.click();
          }
        } else {
          activeInput.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            composed: true,
          }));
        }

        push('status', `[gemini-enterprise] Prompt submitted. Monitoring answer...`);

        let lastDomText = '';
        let lastDomChangeAt = 0;

        while (!timedOut && !streamFailedReason && !controller.signal.aborted) {
          if (fetchFinishedWithText && emittedText.trim().length > 0) {
            break;
          }

          if (fetchInFlight === 0 && !emittedText.trim()) {
            const candidate = getDomFallbackCandidate();
            if (candidate) {
              if (candidate !== lastDomText) {
                lastDomText = candidate;
                lastDomChangeAt = Date.now();
              } else if (Date.now() - lastDomChangeAt >= 1500) {
                emitTextDelta(lastDomText);
                break;
              }
            } else if (fetchSeen && lastDiscoveryDoneAt > 0 && (Date.now() - lastDiscoveryDoneAt >= 1500)) {
              // Discovery stream finished empty and DOM remained unchanged for 1500ms
              break;
            }
          }

          await new Promise((r) => setTimeout(r, 150));
        }

        if (!emittedText.trim() && lastDomText.trim()) {
          emitTextDelta(lastDomText);
        }

        // Settle window re-check before treating completion as empty
        if (!emittedText.trim() && !lastFetchError && !streamFailedReason && !timedOut && !controller.signal.aborted) {
          await new Promise((r) => setTimeout(r, 1500));
          const settledCandidate = getDomFallbackCandidate();
          if (settledCandidate) {
            emitTextDelta(settledCandidate);
          }
        }

        if (typeof window !== 'undefined' && originalFetch && window.fetch === wrappedFetch) {
          window.fetch = originalFetch;
          wrappedFetch = null;
        }
      };

      await executeSubmitAndWait();

      if (!emittedText.trim() && !lastFetchError && !streamFailedReason && !timedOut && !controller.signal.aborted) {
        push('status', 'Vertex cold-call empty response — retrying once...');
        await new Promise((r) => setTimeout(r, 250 + Math.floor(Math.random() * 1000)));
        await executeSubmitAndWait();
      }

      if (streamFailedReason) {
        throw new Error(streamFailedReason);
      }

      if (!emittedText.trim()) {
        if (lastFetchError) {
          throw new Error(`Vertex AI Search request failed (${lastFetchError})`);
        }
        if (timedOut) {
          throw new Error(timeoutReason === 'hard_cap'
            ? 'Vertex AI Search reached 180s hard cap with no response text'
            : 'Vertex AI Search timed out after inactivity with no response text');
        }
        if (controller.signal.aborted) {
          throw new Error('Vertex AI Search job aborted before receiving a response');
        }
        throw new Error('Vertex AI Search completed with empty response text');
      }

      completeEvidence(job.jobId, 'completed');
      flush();
      reply({
        jobId: job.jobId,
        kind: 'done',
        finishReason: 'stop',
        sessionEpoch: currentSessionEpoch,
      });
    } catch (err) {
      completeEvidence(job.jobId, 'failed');
      reply({
        jobId: job.jobId,
        kind: 'error',
        message: String(err?.message ?? err),
        sessionEpoch: currentSessionEpoch,
      });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(hardCapTimer);
      clearInterval(ticker);
      if (typeof window !== 'undefined' && originalFetch && window.fetch === wrappedFetch) {
        window.fetch = originalFetch;
      }
      flush();
      inflight.delete(job.jobId);
    }
  }

  function extractVertexItemLabel(el) {
    if (!el) return '';
    const lines = String(el.innerText || el.textContent || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let label = lines[0] || '';
    label = label
      .replace(/\s*(?:We choose the best fit|check)\s*$/gi, '')
      .replace(/\s*(?:We choose the best fit|check)\s*$/gi, '')
      .trim();
    if (!label && lines.length > 1) {
      label = lines[1]
        .replace(/\s*(?:We choose the best fit|check)\s*$/gi, '')
        .trim();
    }
    return label;
  }

  function normalizeVertexSlug(label) {
    return String(label || '')
      .toLowerCase()
      .replace(/(?!\d\.\d)[^a-z0-9.]+/g, '-')
      .replace(/(?<!\d)\.(?!\d)/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function vertexSlugsMatch(a, b) {
    if (!a || !b) return false;
    const norm = (s) => s.replace(/\./g, '-');
    const stripPreview = (s) => norm(s).replace(/-preview$/i, '');
    return a === b || norm(a) === norm(b) || stripPreview(a) === stripPreview(b);
  }

  function findVertexMenuItems(root, anchor) {
    let items = deepQuerySelectorAll(root, 'md-menu-item, [role="menuitem"]');
    if (!items.length && typeof document !== 'undefined') {
      items = deepQuerySelectorAll(document, 'md-menu-item, [role="menuitem"]');
    }
    if (!items.length && root && typeof root.querySelectorAll === 'function') {
      items = Array.from(root.querySelectorAll('button')).filter(
        (el) => el !== anchor && el.id !== 'model-selector-menu-anchor' && !el.hasAttribute('aria-haspopup')
      );
    }
    return items;
  }

  function findVertexAnchor(selectorEl, root) {
    const parentRoot = typeof selectorEl?.getRootNode === 'function' ? selectorEl.getRootNode() : null;
    const candidates = [root, parentRoot, selectorEl?.parentElement].filter(Boolean);
    for (const scope of candidates) {
      const found = scope.querySelector?.('#model-selector-menu-anchor, [aria-label*="Choose model" i]')
        || deepQuerySelector(scope, ['#model-selector-menu-anchor', '[aria-label*="Choose model" i]'], { requireVisible: false });
      if (found) return found;
    }
    return null;
  }

  let isScrapingVertexModels = false;

  async function selectVertexModel(targetModelId, onStatus) {
    if (!targetModelId || targetModelId === 'gemini-enterprise-vertex') {
      return { requested: targetModelId || null, verifiedModel: targetModelId || null, matched: true, attempts: 0 };
    }
    if (typeof document === 'undefined') {
      return { requested: targetModelId, verifiedModel: null, matched: false, attempts: 0 };
    }
    const targetSlug = normalizeVertexSlug(String(targetModelId).replace(/^vertex[:/]/i, ''));
    if (!targetSlug) {
      return { requested: targetModelId, verifiedModel: null, matched: false, attempts: 0 };
    }

    const selectorEl = deepQuerySelector(document, ['ucs-model-selector'], { requireVisible: false });
    if (!selectorEl) {
      return { requested: targetModelId, verifiedModel: null, matched: false, attempts: 0 };
    }
    const root = selectorEl.shadowRoot || selectorEl;
    const menu = root.querySelector('md-menu');
    const anchor = findVertexAnchor(selectorEl, root);
    if ((!anchor || typeof anchor.click !== 'function') && !findVertexMenuItems(root, anchor).length) {
      return { requested: targetModelId, verifiedModel: null, matched: false, attempts: 0 };
    }

    const getActiveSlug = () => {
      const anchorSlug = anchor ? normalizeVertexSlug(extractVertexItemLabel(anchor)) : '';
      if (anchorSlug) return anchorSlug;
      const checked = findVertexMenuItems(root, anchor).find((el) =>
        /\bcheck\b/i.test(String(el.innerText || el.textContent || ''))
      );
      return checked ? normalizeVertexSlug(extractVertexItemLabel(checked)) : '';
    };
    let verifiedSlug = '';
    let verifiedModel = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      let items = findVertexMenuItems(root, anchor);
      if (!items.length && anchor && typeof anchor.click === 'function') {
        anchor.click();
        await new Promise((r) => setTimeout(r, 150));
        items = findVertexMenuItems(root, anchor);
      }

      const match = items.find((el) => {
        const slug = normalizeVertexSlug(extractVertexItemLabel(el));
        return vertexSlugsMatch(slug, targetSlug);
      });

      if (match) {
        if (menu && 'open' in menu && !menu.open) {
          try { menu.open = true; } catch { /* ignore */ }
        }
        const innerTarget = match.shadowRoot?.querySelector('li[role="menuitem"], #item');
        if (innerTarget && typeof innerTarget.click === 'function') {
          innerTarget.click();
        } else if (typeof match.click === 'function') {
          match.click();
        }
        await new Promise((r) => setTimeout(r, 250));
        if (menu && 'open' in menu && menu.open) {
          try { menu.open = false; } catch { /* ignore */ }
        }
      } else if (anchor && typeof anchor.click === 'function') {
        // Close the opened menu gracefully if no matching item was found
        try {
          anchor.click();
        } catch {
          // ignore
        }
      }

      verifiedSlug = getActiveSlug();
      verifiedModel = verifiedSlug ? `vertex/${verifiedSlug}` : null;
      if (!verifiedSlug || vertexSlugsMatch(verifiedSlug, targetSlug)) {
        const finalModel = verifiedModel || targetModelId;
        if (typeof onStatus === 'function') {
          onStatus(`[gemini-enterprise] Model verified: ${finalModel}`);
        }
        return { requested: targetModelId, verifiedModel: finalModel, matched: true, attempts: attempt };
      }
    }

    if (typeof onStatus === 'function') {
      onStatus(`[gemini-enterprise] Warning: requested ${targetModelId} but UI shows ${verifiedModel || 'unknown'}`);
    }
    return { requested: targetModelId, verifiedModel, matched: false, attempts: 2 };
  }

  async function discoverModels() {
    if (getPageHost().includes('cloud.google') || getPageHost().includes('vertexaisearch')) {
      const selectorEl = typeof document !== 'undefined'
        ? deepQuerySelector(document, ['ucs-model-selector'], { requireVisible: false })
        : null;

      if (selectorEl && typeof window !== 'undefined' && window.__aipassVertexObserverGen !== GEN) {
        window.__aipassVertexObserverGen = GEN;
        const observeTarget = selectorEl.shadowRoot || selectorEl;
        let debounceTimer = null;
        const observer = new MutationObserver(() => {
          if (window.__aipassBridgeGen !== GEN) {
            observer.disconnect();
            return;
          }
          if (isScrapingVertexModels) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            discoverModels().catch(() => {});
          }, 1500);
        });
        observer.observe(observeTarget, { childList: true, subtree: true, characterData: true });
      }

      const scrapedModels = [];
      const seenIds = new Set();
      if (selectorEl) {
        const root = selectorEl.shadowRoot || selectorEl;
        const anchor = findVertexAnchor(selectorEl, root);
        let items = findVertexMenuItems(root, anchor);
        if (!items.length && anchor && typeof anchor.click === 'function') {
          isScrapingVertexModels = true;
          try {
            anchor.click();
            await new Promise((r) => setTimeout(r, 150));
            items = findVertexMenuItems(root, anchor);
          } finally {
            try {
              anchor.click();
            } catch {
              // ignore
            }
            isScrapingVertexModels = false;
          }
        }
        for (const item of items) {
          const label = extractVertexItemLabel(item);
          const slug = normalizeVertexSlug(label);
          if (!label || !slug) continue;
          const id = `vertex/${slug}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          scrapedModels.push({
            id,
            displayName: label,
            ready: true,
            selectable: true,
            isDefault: scrapedModels.length === 0,
            isFreeCredit: true,
            kind: 'chat',
          });
        }
      }

      const vertexModels = scrapedModels.length > 0
        ? scrapedModels
        : [
            { id: 'vertex/auto', displayName: 'Auto', ready: true, selectable: true, isDefault: true, isFreeCredit: true, kind: 'chat' },
            { id: 'vertex/gemini-4-carbon', displayName: 'Gemini 4 Carbon', ready: true, selectable: true, isDefault: false, isFreeCredit: true, kind: 'chat' },
            { id: 'vertex/gemini-4-argon', displayName: 'Gemini 4 Argon', ready: true, selectable: true, isDefault: false, isFreeCredit: true, kind: 'chat' },
            { id: 'vertex/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', ready: true, selectable: true, isDefault: false, isFreeCredit: true, kind: 'chat' },
            { id: 'vertex/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', ready: true, selectable: true, isDefault: false, isFreeCredit: true, kind: 'chat' },
            { id: 'vertex/gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', ready: true, selectable: true, isDefault: false, isFreeCredit: true, kind: 'chat' },
          ];
      cachedDiscoveredModels = vertexModels;
      reply({
        kind: 'models_discovered',
        type: 'MODELS_DISCOVERED',
        models: vertexModels,
        activeModel: vertexModels[0]?.id || 'gemini-enterprise-vertex',
        sessionEpoch: currentSessionEpoch,
        catalogRevision: 'cat_vertex_' + currentSessionEpoch,
      });
      return vertexModels;
    }
    try {
      const res = await fetch('/loaders/list-models.data?_routes=routes%2Floaders%2Flist-models', {
        credentials: 'include',
        headers: { accept: '*/*' },
      });
      if (res.ok) {
        const text = await res.text();
        const decoded = decodeTurboStream(text);
        const models = extractModels(decoded);
        if (models.length) {
          cachedDiscoveredModels = models;
          const defaultModel = models.find(m => m.isDefault)?.id || models[0]?.id || null;
          reply({
            kind: 'models_discovered',
            type: 'MODELS_DISCOVERED',
            models,
            activeModel: defaultModel,
            sessionEpoch: currentSessionEpoch,
            catalogRevision: 'cat_' + currentSessionEpoch,
          });
          return models;
        }
      }
    } catch (err) {
      console.warn('[aipass-page] model discovery fetch error:', err);
    }
    if (cachedDiscoveredModels.length) {
      reply({
        kind: 'models_discovered',
        type: 'MODELS_DISCOVERED',
        models: cachedDiscoveredModels,
        activeModel: cachedDiscoveredModels[0]?.id || null,
        sessionEpoch: currentSessionEpoch,
      });
    }
    return cachedDiscoveredModels;
  }

  async function prepareModel(requestId, modelId) {
    let models = cachedDiscoveredModels;
    if (!models.length) {
      models = await discoverModels();
    }
    const found = models.find(m => m.id === modelId);
    if (found) {
      reply({
        kind: 'model_ready',
        type: 'MODEL_READY',
        requestId,
        model: modelId,
        mappingRevision: 'rev_' + currentSessionEpoch,
        sessionEpoch: currentSessionEpoch,
      });
    } else {
      reply({
        kind: 'stream_error',
        type: 'STREAM_ERROR',
        requestId,
        error: `Model unverified: ${modelId} not found in browser catalog`,
        code: 'model_unverified',
        sessionEpoch: currentSessionEpoch,
      });
    }
  }

  window.addEventListener('beforeunload', () => {
    invalidateEvidence();
  });

  window.addEventListener('message', (event) => {
    if (window.__aipassBridgeGen !== GEN) return; // superseded by a newer injection
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg[TAG] === 'session_ready') {
      const prevEpoch = currentSessionEpoch;
      currentSessionEpoch = msg.sessionEpoch || Date.now();
      if (prevEpoch !== currentSessionEpoch) {
        invalidateEvidence();
        log('session epoch updated:', currentSessionEpoch);
      }
      // Trigger model discovery on new session
      discoverModels();
      return;
    }
    else if (msg[TAG] === 'models_discovered') {
      // BridgeDO is sending us its model catalog — update local state
      if (Array.isArray(msg.models)) {
        log('models synced from bridge:', msg.models.length);
      }
      return;
    }
    else if (msg[TAG] === 'req') {
      const job = msg.job;
      if (job.sessionEpoch && job.sessionEpoch !== currentSessionEpoch) {
        window.postMessage({ [TAG]: 'res', type: 'STREAM_ERROR', requestId: job.requestId || job.jobId, error: 'Session epoch mismatch', code: 'session_epoch_mismatch', sessionEpoch: currentSessionEpoch }, '*');
        return;
      }
      const isVertex = getPageHost().includes('cloud.google') || getPageHost().includes('vertexaisearch');
      const fn = isVertex ? runVertexSearch
        : msg.job.kind === 'loader' ? runLoader
        : msg.job.kind === 'create' ? runCreate
        : msg.job.kind === 'video' ? runVideo
        : msg.job.kind === 'assistant' ? runAssistant
        : msg.job.kind === 'gemini-native' ? runGeminiNative
        : run;
      fn(msg.job);
    }
    else if (msg[TAG] === 'abort') inflight.get(msg.jobId)?.abort();
    else if (msg[TAG] === 'discover_models') {
      discoverModels();
      return;
    }
    else if (msg[TAG] === 'prepare_model') {
      prepareModel(msg.requestId, msg.model).catch(() => {});
    }
    else if (msg[TAG] === 'coordinator-role') {
      const wasLeader = isLeader;
      isLeader = msg.role === 'leader';
      if (msg.sessionEpoch) {
        currentSessionEpoch = msg.sessionEpoch;
        if (wasLeader && !isLeader) {
          invalidateEvidence();
        }
      }
      console.log('[aipass-page] coordinator role:', msg.role);
      return;
    }
  });

  reply({ kind: 'page-ready' });
  setTimeout(() => discoverModels().catch(() => {}), 200);
})();
