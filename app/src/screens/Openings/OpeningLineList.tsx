import { useState } from 'react';
import type { ArsenalSummary } from '../../ui/services';
import { useServices } from '../../ui/ServicesContext';
import { useAsync } from '../../ui/hooks';
import { ErrorNote,Loading } from '../../components/common/ui';

export function OpeningLineList({ arsenal,onPractice }: { arsenal: ArsenalSummary; onPractice(lineId: string): void }) {
  const { training } = useServices(), [open,setOpen] = useState(false), [limit,setLimit] = useState(20);
  const data = useAsync(() => open && training.repertoire.lines ? training.repertoire.lines(arsenal.id) : Promise.resolve(null),[open,arsenal.id]);
  if (!training.repertoire.lines) return null;
  return <details className="options" onToggle={(e) => setOpen(e.currentTarget.open)}><summary>Lines in {arsenal.name}</summary>
    {open && <div className="options-body">{data.loading && <Loading />}<ErrorNote error={data.error} />{data.error && <button type="button" className="btn" onClick={data.reload}>Retry lines</button>}
      {data.data?.length === 0 && <p className="small muted">Add a line to this opening set first.</p>}
      {data.data?.slice(0,limit).map((line) => <div className="card" key={line.lineId}><p className="small">{line.sanLine.join(' ')}</p>
        <p className="small muted">{line.retentionPct === null ? 'No recall score yet.' : `${Math.round(line.retentionPct)}% recalled in ${line.reviews} recall tries.`}</p>
        <button type="button" className="btn" aria-label={`Practise line ${line.sanLine.join(' ')}`} onClick={() => onPractice(line.lineId)}>Practise this line</button>
      </div>)}
      {!!data.data && data.data.length > limit && <button type="button" className="btn" onClick={() => setLimit((n) => n + 20)}>More lines</button>}
    </div>}
  </details>;
}
