// Small shared UI building blocks.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons';
import { useNav } from '../../ui/stores';
import { APP_NAME } from '../../shared/branding';

/** Settings is one tap away from every main screen. */
const ROOT_TITLES = new Set([APP_NAME, 'Today', 'Train']);
export function SettingsButton() {
  const go = useNav((n) => n.go);
  const route = useNav((n) => n.route);
  // Settings returns to the tab it was opened from, not to a fixed one (a child who came from Play must land back on Play).
  return <button type="button" className="icon-btn" aria-label="Settings" onClick={() => go('settings', { from: route })}><Icon name="gear" /><span className="icon-btn-label">Settings</span></button>;
}

export function Screen({ title, subtitle, children, actions }: { title: string; subtitle?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="screen" aria-label={title}>
      <header className="screen-head">
        <div><h1>{title}</h1>{subtitle && <p className="muted">{subtitle}</p>}</div>
        {actions ?? (ROOT_TITLES.has(title) ? <SettingsButton /> : null)}
      </header>
      {children}
    </section>
  );
}

export function Card({ title, children, footer, tone }: { title?: ReactNode; children?: ReactNode; footer?: ReactNode; tone?: 'warn' | 'ok' | 'danger' }) {
  return (
    <div className={`card${tone ? ` card-${tone}` : ''}`}>
      {title && <h2 className="card-title">{title}</h2>}
      {children}
      {footer && <div className="card-foot">{footer}</div>}
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: { id: NoInfer<T>; label: string }[]; value: T; onChange(v: T): void; label: string }) {
  const row = useRef<HTMLDivElement>(null);
  // One scrolling row: bring the selected tab into view (a screen can open on its 5th tab).
  useEffect(() => {
    const el = row.current; const on = el?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (el && on) el.scrollLeft = Math.max(0, on.offsetLeft - 16);
  }, [value]);
  return (
    <>
      <div className="tabs" role="tablist" aria-label={label} ref={row}>
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={value === t.id} tabIndex={value === t.id ? 0 : -1} className={value === t.id ? 'tab active' : 'tab'} onClick={() => onChange(t.id)} onKeyDown={(e) => {
            const at = tabs.findIndex((item) => item.id === t.id);
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : e.key === 'ArrowRight' ? (at + 1) % tabs.length : e.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length : null;
            if (next === null) return;
            e.preventDefault(); onChange(tabs[next]!.id); row.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}>
            {t.label}
          </button>
        ))}
      </div>
      {/* On a narrow phone a row of pills either scrolls out of reach or stacks the board off the screen: one named picker instead. */}
      <div className="tabs-compact">
        <select className="tabs-select" aria-label={label} value={value} onChange={(e) => onChange(e.target.value as T)}>
          {tabs.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
        <span className="tabs-caret" aria-hidden="true">⌄</span>
      </div>
    </>
  );
}

/** Quiet loading state: shown at once (a blank screen after a tap reads as "stuck"), one short plain sentence. */
export function Loading({ what = 'One moment' }: { what?: string }) {
  return <p className="muted loading-slot loading-row" role="status"><span className="spinner" aria-hidden="true" />{what}…</p>;
}

/** A grey block the size of the thing being fetched, for waits long enough that the shape helps. */
export function LoadingBlock({ what = 'One moment', lines = 2 }: { what?: string; lines?: number }) {
  return (
    <div role="status">
      <p className="muted loading-row"><span className="spinner" aria-hidden="true" />{what}…</p>
      <div aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => <div key={i} className="skeleton skeleton-line" />)}
      </div>
    </div>
  );
}
/** Nothing here yet: say what this screen will hold and what to do next, instead of a bare line of grey text. */
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children}
    </div>
  );
}

export function ErrorNote({ error }: { error: string | null }) { return error ? <p className="error" role="alert">{error}</p> : null; }

/** "Lichess features need internet" (§5.2 queue rules, Invariant 6). */
export function OfflineBanner({ online, feature = 'This feature' }: { online: boolean; feature?: string }) {
  if (online) return null;
  return <div className="banner banner-offline" role="status">{feature} needs internet.</div>;
}

/** Two-step confirmation for destructive actions. */
export function ConfirmButton({ label, confirmLabel, prompt, onConfirm, danger, requireText }: {
  label: string; confirmLabel: string; prompt: string; onConfirm(): void | Promise<void>; danger?: boolean; requireText?: string;
}) {
  const [asking, setAsking] = useState(false);
  const [typed, setTyped] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (asking) dialog.current?.querySelector<HTMLElement>('input, button:not(:disabled)')?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      opener.current?.focus();
    }
  }, [asking]);
  const close = () => { returnFocus.current = true; setAsking(false); setTyped(''); };
  if (!asking) return <button ref={opener} type="button" className={danger ? 'btn btn-danger-outline' : 'btn'} onClick={() => setAsking(true)}>{label}</button>;
  const ok = !requireText || typed.trim().toUpperCase() === requireText.toUpperCase();
  return (
    <div ref={dialog} className="confirm" role="alertdialog" aria-label={prompt} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key !== 'Tab') return;
      const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)')];
      const first = controls[0], last = controls.at(-1);
      const boundary = event.shiftKey ? first : last;
      if (event.target === boundary) { event.preventDefault(); (event.shiftKey ? last : first)?.focus(); }
    }}>
      <p>{prompt}</p>
      {requireText && (
        <label className="field">Type {requireText} to confirm
          <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={`Type ${requireText} to confirm`} />
        </label>
      )}
      <div className="row">
        <button type="button" className="btn" onClick={close}>Cancel</button>
        <button type="button" className={danger ? 'btn btn-danger' : 'btn btn-primary'} disabled={!ok} onClick={() => { close(); void onConfirm(); }}>{confirmLabel}</button>
      </div>
    </div>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return <div className="stat"><div className="stat-value">{value}</div><div className="stat-label">{label}</div>{hint && <div className="muted small">{hint}</div>}</div>;
}

/** A large tappable row that leads to another screen: one title, at most one quiet line, a chevron. */
export function RowLink({ title, note, onClick }: { title: string; note?: ReactNode; onClick(): void }) {
  return (
    <button type="button" className="row-link" onClick={onClick}>
      <span className="row-link-text"><strong>{title}</strong>{note && <span className="muted small">{note}</span>}</span>
      <Icon name="chevron" />
    </button>
  );
}
