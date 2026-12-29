import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { readAppTheme } from '@/lib/uiFrame';

type Message = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> };
/** What a tool answered, in the words of MCP. */
export type ToolResult = {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
};

const MAX_HEIGHT = 20_000;

/** The app's colours under the names MCP Apps gives them. */
function look(language: string) {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    locale: language,
    platform: 'web',
    displayMode: 'inline',
    styles: {
      variables: {
        '--color-background-primary': v('--card'),
        '--color-background-secondary': v('--muted'),
        '--color-background-inverse': v('--primary'),
        '--color-text-primary': v('--foreground'),
        '--color-text-secondary': v('--muted-foreground'),
        '--color-text-inverse': v('--primary-foreground'),
        '--color-text-danger': v('--destructive-foreground'),
        '--color-border-primary': v('--input'),
        '--color-ring-primary': v('--ring'),
        '--font-sans': readAppTheme().vars['--talos-font'] ?? '',
        '--border-radius-md': '8px',
      },
    },
  };
}

/** The page a plugin brings (MCP Apps). It is foreign code: the server sends it
 *  with a policy that gives it an origin of its own and no network, and all it
 *  gets from here is colours, language and the tools of its own plugin. */
export function PluginPage({ src, title, onCall }: { src: string; title: string; onCall: (tool: string, args: unknown) => Promise<ToolResult> }) {
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const frame = useRef<HTMLIFrameElement>(null);
  const ready = useRef(false);
  const run = useRef(onCall);
  run.current = onCall;
  const [height, setHeight] = useState(360);

  useEffect(() => {
    // The frame has no origin to name; the window is what tells it apart.
    const post = (m: object) => frame.current?.contentWindow?.postMessage({ jsonrpc: '2.0', ...m }, '*');
    const fail = (id: Message['id'], code: number, message: string) => post({ id, error: { code, message } });
    const onMessage = async (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = e.data as Message | null;
      if (m?.jsonrpc !== '2.0' || typeof m.method !== 'string') return;
      const params = m.params ?? {};
      if (m.method === 'ui/notifications/initialized') ready.current = true;
      else if (m.method === 'ui/notifications/size-changed') {
        const h = Number(params.height);
        if (Number.isFinite(h)) setHeight(Math.min(MAX_HEIGHT, Math.max(120, Math.ceil(h) + 4)));
      } else if (m.id === undefined) return;
      else if (m.method === 'ui/initialize') {
        ready.current = false;
        post({
          id: m.id,
          result: { protocolVersion: '2026-01-26', hostInfo: { name: 'talos', version: '1' }, hostCapabilities: { serverTools: {} }, hostContext: look(language) },
        });
      } else if (m.method === 'tools/call') {
        if (typeof params.name !== 'string') return fail(m.id, -32602, 'name');
        try {
          post({ id: m.id, result: await run.current(params.name, params.arguments ?? {}) });
        } catch (error) {
          fail(m.id, -32000, (error as Error).message);
        }
      } else if (m.method === 'ping') post({ id: m.id, result: {} });
      else fail(m.id, -32601, 'not available');
    };
    window.addEventListener('message', onMessage);
    const observer = new MutationObserver(() => {
      if (ready.current) post({ method: 'ui/notifications/host-context-changed', params: look(language) });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-brand'] });
    return () => {
      window.removeEventListener('message', onMessage);
      observer.disconnect();
    };
  }, [language]);

  return <iframe key={language} ref={frame} src={src} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" className="block w-full border-0" style={{ height }} />;
}
