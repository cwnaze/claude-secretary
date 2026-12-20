'use client';

import s from './ScheduleNote.module.css';

// Where a job that runs on its own is set up (#66): the local scheduler on the Settings page.
export function ScheduleNote({ children }: { children?: React.ReactNode }) {
  return (
    <p className={s.note}>
      <span className="spark" aria-hidden="true" />Runs on its own once the <a href="/settings#briefings">scheduled jobs</a> are installed on this computer.{children ? <> {children}</> : ' You can still run it yourself.'}
    </p>
  );
}
