import { useEffect, useMemo, useState } from 'react';
import type { BoardArrow, Color } from '../../shared/types';
import type { OpponentThreatReport, ThreatMove } from '../../domain/opponentThreats';
import type { AppServices, PositionThreatRequest } from '../../ui/services';
import { useNav } from '../../ui/stores';
import { errorText } from '../../ui/hooks';
import { ErrorNote } from '../common/ui';

const MAX_SHOWN = 6;
const colorName: Record<Color, string> = { WHITE: 'White', BLACK: 'Black' };

export function useThreatOverlay(load?: AppServices['positionThreats'], request?: PositionThreatRequest) {
  const locked = useNav((state) => state.locked);
  const [enabled, setEnabled] = useState(false);
  const [state, setState] = useState<{ scope: object; report?: OpponentThreatReport; error?: string }>();
  const positionKey = request && JSON.stringify(request);
  // The position's serialized identity is stable when the screen refreshes unrelated analysis metadata.
  const scope = useMemo(() => request ? { request } : null, [positionKey, load]);
  const available = !locked && !!load && !!scope;
  const active = available && enabled;

  useEffect(() => {
    if (locked) setEnabled(false);
    const hide = () => { if (document.visibilityState === 'hidden') setEnabled(false); };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, [locked]);

  useEffect(() => {
    if (!active || !scope || !load) return;
    let current = true;
    void load(scope.request).then((report) => {
      if (current) setState({ scope, report });
    }, (error: unknown) => {
      if (current) setState({ scope, error: errorText(error) });
    });
    return () => { current = false; };
  }, [active, load, scope]);

  const visible = active && state?.scope === scope ? state : undefined;
  const arrows: BoardArrow[] = [];
  for (const move of visible?.report?.moves.slice(0, MAX_SHOWN) ?? []) {
    const orig = move.uci.slice(0, 2), dest = move.uci.slice(2, 4);
    if (!arrows.some((arrow) => arrow.orig === orig && arrow.dest === dest)) {
      arrows.push({ orig, dest, brush: move.check === 'MATE' ? 'red' : 'yellow' });
    }
  }

  return { available, active, arrows, report: visible?.report, error: visible?.error,
    toggle: () => { setState(undefined); setEnabled((value) => !value); } };
}

function description(move: ThreatMove, defender: string): string {
  const capture = move.capture ? `captures the ${move.capture.role} on ${move.capture.square}` : '';
  const check = move.check === 'MATE' ? `checkmates ${defender}` : move.check === 'CHECK' ? `checks the ${defender} king` : '';
  return `${move.san} ${[capture, check].filter(Boolean).join(' and ')}.`;
}

function ThreatReport({ report }: { report: OpponentThreatReport }) {
  if (report.basis === 'UNAVAILABLE') return <p className="small">Threats are unavailable for this position.</p>;
  const turn = colorName[report.turn], attacker = colorName[report.attacker], defender = colorName[report.defender];
  if (report.basis === 'TERMINAL') return <p className="small">There are no further moves in this position.</p>;
  if (report.basis === 'IN_CHECK') return <p className="small">{turn} is in check and must answer it first.</p>;
  const showList = (moves: ThreatMove[]) => <ul className="plain small">{moves.map((move) => <li key={move.uci}>{description(move, defender)}</li>)}</ul>;
  return <>
    <p className="small">{report.basis === 'TURN' ? `${turn} to move.` : `If ${turn} could pass, ${attacker} would move next.`}</p>
    {report.moves.length ? showList(report.moves.slice(0, MAX_SHOWN)) : <p className="small">No immediate legal captures or checks.</p>}
    {report.moves.length > MAX_SHOWN && <details className="options"><summary>More captures and checks</summary>{showList(report.moves.slice(MAX_SHOWN))}</details>}
  </>;
}

export function ThreatOverlay({ controls }: { controls: ReturnType<typeof useThreatOverlay> }) {
  if (!controls.available) return null;
  return <div className="options-body">
    <button type="button" className="btn btn-small" aria-pressed={controls.active} onClick={controls.toggle}>
      {controls.active ? 'Hide opponent threats' : 'Show opponent threats'}
    </button>
    {controls.active && <div aria-live="polite">
      <ErrorNote error={controls.error ?? null} />
      {controls.report ? <ThreatReport report={controls.report} /> : !controls.error && <p className="small">Checking threats…</p>}
    </div>}
  </div>;
}
