type Task = () => void | Promise<void>;
type Schedule = (run: () => void) => void;

// Coalesce repeated notifications and yield to the UI between auxiliary reads.
export function createPdvBackgroundQueue(schedule: Schedule = (run) => { setTimeout(run, 200); }) {
  const pending = new Set<Task>();
  let scheduled = false;
  let running = false;
  const pump = () => {
    if (scheduled || running || pending.size === 0) return;
    scheduled = true;
    schedule(() => {
      scheduled = false;
      const task = pending.values().next().value;
      if (!task) return;
      pending.delete(task);
      running = true;
      void Promise.resolve().then(task).catch(() => {
        // Auxiliary failures must not block subsequent jobs.
      }).finally(() => { running = false; pump(); });
    });
  };
  return {
    enqueue(task: Task) { pending.add(task); pump(); },
    cancel(task: Task) { pending.delete(task); }
  };
}
export const pdvBackgroundQueue = createPdvBackgroundQueue();
