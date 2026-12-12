import { Card, Loading } from '../../components/common/ui';
import { useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';

export function TrainingProgress() {
  const services = useServices();
  const data = useAsync(async () => {
    const measures = [
      ['Lessons', async () => {
        const levels = await services.learning?.levels();
        if (!levels?.length) return 'No lessons to count yet.';
        const complete = levels.reduce((total, level) => total + level.completed, 0);
        const available = levels.reduce((total, level) => total + level.lessonIds.length, 0);
        return `${complete} of ${available} complete`;
      }],
      ['Practice puzzles', async () => {
        const themes = await services.practice?.themes();
        if (!themes?.length) return 'No practice puzzles to count yet.';
        const solved = themes.reduce((total, theme) => total + theme.done, 0);
        const available = themes.reduce((total, theme) => total + theme.total, 0);
        return `${solved} of ${available} solved`;
      }],
      ['Openings', async () => {
        const sets = await services.training.repertoire.list();
        if (!sets.length) return 'No opening sets yet.';
        const lines = sets.reduce((total, set) => total + set.lineCount, 0);
        const due = sets.reduce((total, set) => total + set.dueCount, 0);
        return `${lines} ${lines === 1 ? 'line' : 'lines'} saved · ${due} ${due === 1 ? 'review' : 'reviews'} due across your sets`;
      }],
      ['Endgame lessons', async () => {
        const lessons = await services.training.endgames.curriculum();
        const tracked = lessons.filter((lesson) => lesson.mastery);
        if (!tracked.length) return 'No tracked endings yet.';
        return `${tracked.filter((lesson) => lesson.mastery?.mastered).length} of ${tracked.length} mastered`;
      }],
    ] as const;
    const results = await Promise.allSettled(measures.map(([, read]) => read()));
    return results.map((result, index) => ({ label: measures[index]![0], value: result.status === 'fulfilled' ? result.value : null }));
  }, [services]);

  return <Card title="Training progress">
    {data.loading && <Loading what="Reading training progress" />}
    {data.data && <ul className="quiet-lines small" aria-label="Saved training totals">
      {data.data.map(({ label, value }) => <li key={label}>
        <strong>{label}</strong> <span className="muted">{value ?? <span role="status">Could not load progress.</span>}</span>
      </li>)}
    </ul>}
    {data.data?.some(({ value }) => value === null) && <button type="button" className="btn btn-small" onClick={data.reload}>Retry training progress</button>}
  </Card>;
}
