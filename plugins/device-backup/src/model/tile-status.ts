import type {CloudState, Status, Zone} from './api';
import {type RunTone, runTone} from './run-text';

export type TileBackendDown = 'unavailable' | 'not-approved';

export type TileLastStatus =
  | {kind: 'never'}
  | {kind: 'running'}
  | {kind: 'ok'; at: string; tone: RunTone}
  | {kind: 'failed'; at: string; tone: RunTone}
  | {kind: 'unconfirmed'; at: string; tone: RunTone}
  | {kind: 'missed'; at: string};

/** What the tile says about the cloud copy: off, on with nothing sent, or how the newest send went. */
export type TileCloud =
  | {kind: 'off'}
  | {kind: 'none'}
  | {kind: 'sending'}
  | {kind: 'sent'; at: string}
  | {kind: 'failed'; at: string}
  | {kind: 'retry'; at: string};

export type TileStatus =
  | {kind: 'backend-unavailable'}
  | {kind: 'not-approved'}
  | {kind: 'ready'; last: TileLastStatus; cloud: TileCloud; next: string | null; zone: Zone};

function tileCloud(cloud: CloudState): TileCloud {
  if (!cloud.settings.enabled) {
    return {kind: 'off'};
  }

  // A send that goes on, or one that waits for its retry, is newer than the result before it.
  if (cloud.upload !== null) {
    return {kind: 'sending'};
  }

  if (cloud.pending !== null) {
    return {kind: 'retry', at: cloud.pending.retryAt};
  }

  if (cloud.last === null) {
    return {kind: 'none'};
  }

  return {kind: cloud.last.ok ? 'sent' : 'failed', at: cloud.last.at};
}

function missedAfterLast(status: Status): string | null {
  if (status.missed === null) {
    return null;
  }

  if (status.last === null) {
    return status.missed;
  }

  return Date.parse(status.missed) > Date.parse(status.last.finishedAt) ? status.missed : null;
}

/** Projects the fields the dashboard tile needs from the backup status response. */
export function tileStatus(status: Status | null, down: TileBackendDown | null): TileStatus | null {
  if (down === 'not-approved') {
    return {kind: 'not-approved'};
  }

  if (down === 'unavailable') {
    return {kind: 'backend-unavailable'};
  }

  if (status === null) {
    return null;
  }

  let last: TileLastStatus;
  const missed = missedAfterLast(status);

  if (status.run.running) {
    last = {kind: 'running'};
  } else if (missed !== null) {
    last = {kind: 'missed', at: missed};
  } else if (status.last === null) {
    last = {kind: 'never'};
  } else {
    const tone = runTone(status.last);
    const kind = tone === 'success' ? 'ok' : tone === 'warning' ? 'unconfirmed' : 'failed';

    last = {kind, at: status.last.finishedAt, tone};
  }

  return {kind: 'ready', last, cloud: tileCloud(status.cloud), next: status.next, zone: status.zone};
}
