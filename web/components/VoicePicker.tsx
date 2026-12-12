'use client';

import { useEffect, useState } from 'react';
import { canSpeak, voices } from '@/lib/voice';

// The browser's speech voices, for the voice_name setting. Blank = the system voice.
export function VoicePicker({ id, className, describedBy, value, onChange }: {
  id: string; className?: string; describedBy?: string; value: string; onChange: (v: string) => void;
}) {
  const [list, setList] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    if (!canSpeak()) return;
    const load = () => setList(voices().slice().sort((a, b) => Number(b.lang.startsWith(navigator.language.slice(0, 2))) - Number(a.lang.startsWith(navigator.language.slice(0, 2))) || a.name.localeCompare(b.name)));
    load();
    window.speechSynthesis.addEventListener?.('voiceschanged', load);
    return () => window.speechSynthesis.removeEventListener?.('voiceschanged', load);
  }, []);
  const known = !value || list.some((v) => v.name === value);
  return (
    <select id={id} className={className} aria-describedby={describedBy} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">System voice</option>
      {!known && <option value={value}>{value} (not in this browser)</option>}
      {list.map((v) => <option key={v.voiceURI} value={v.name}>{v.name} · {v.lang}</option>)}
    </select>
  );
}
