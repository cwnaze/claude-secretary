// Playing an MP3 on this computer, for `sec speak`. No dependencies: it runs the first audio player
// found (afplay on macOS; mpg123, ffplay, mpv or cvlc on Linux), always as a plain argument list,
// never through a shell. $SECRETARY_AUDIO_PLAYER names another player (tests use a fake one).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PLAYERS = {
  darwin: [['afplay', []]],
  linux: [
    ['mpg123', ['-q']],
    ['ffplay', ['-nodisp', '-autoexit', '-loglevel', 'quiet']],
    ['mpv', ['--no-video', '--really-quiet']],
    ['cvlc', ['--play-and-exit', '--quiet']],
  ],
};

function onPath(cmd) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, cmd);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
  }
  return null;
}

// [command, args] for the player to use, or null when none is installed.
export function findPlayer(env = process.env, platform = process.platform) {
  const own = String(env.SECRETARY_AUDIO_PLAYER || '').trim();
  if (own) return [own, []];
  for (const [cmd, args] of PLAYERS[platform] || PLAYERS.linux) {
    const f = onPath(cmd);
    if (f) return [f, args];
  }
  return null;
}

export const speechDir = () => path.join(os.homedir(), '.cache', 'claude-secretary', 'speech');

// Writes the audio to `out` (or a file in the cache) and plays it unless play is false.
// Returns { file, played, player, kept }. A cache file is removed after it has been played.
export function playAudio(buf, { out = null, play = true, env = process.env } = {}) {
  let file = out;
  if (!file) {
    fs.mkdirSync(speechDir(), { recursive: true, mode: 0o700 });
    file = path.join(speechDir(), `speech-${Date.now()}-${process.pid}.mp3`);
  }
  fs.writeFileSync(file, buf, { mode: 0o600 });
  if (!play) return { file, played: false, player: null, kept: true };
  const player = findPlayer(env);
  if (!player) return { file, played: false, player: null, kept: true, note: process.platform === 'win32' ? 'Open the file to listen (no command-line player on Windows).' : 'No audio player found: install mpg123 or ffmpeg (ffplay), or open the file.' };
  const r = spawnSync(player[0], [...player[1], file], { stdio: ['ignore', 'ignore', 'inherit'], env });
  const played = r.status === 0;
  if (played && !out) { try { fs.unlinkSync(file); } catch { /* fine */ } }
  return { file: played && !out ? null : file, played, player: path.basename(player[0]), kept: !played || !!out, ...(played ? {} : { note: `${path.basename(player[0])} could not play it${r.error ? `: ${r.error.message}` : ''}.` }) };
}
