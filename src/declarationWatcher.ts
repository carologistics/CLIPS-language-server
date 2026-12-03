/**
 * @file Watches folders for .clpd changes itself, for clients that can't
 * report file changes (e.g. Neovim on Linux by default). Only the given
 * folders are watched, not their subfolders, to save inotify watches.
 */

import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeclarationFile } from './declarations.js';

/** Most folders watched. */
const MAX_WATCHED = 256;
/** A write often fires several events, which are reported together after this pause. */
const SETTLE_MS = 200;

/** Reports .clpd files created, changed or deleted in watched folders. */
export class DeclarationWatcher {
  /** Watchers by folder path. */
  private readonly watchers = new Map<string, FSWatcher>();
  /** Changed file URIs not yet reported. */
  private readonly pending = new Set<string>();
  /** The settle timer, while changes are pending. */
  private timer: NodeJS.Timeout | undefined;

  /** @param onChange - Called with the changed .clpd URIs. */
  constructor(private readonly onChange: (uris: string[]) => void) {}

  /**
   * Starts watching folders that aren't watched yet.
   *
   * @param dirs - Folder paths.
   */
  watch(dirs: Iterable<string>): void {
    for (const dir of dirs) {
      if (this.watchers.has(dir) || this.watchers.size >= MAX_WATCHED) continue;
      try {
        const watcher = watch(dir, { persistent: false }, (_event, name) => {
          if (name && isDeclarationFile(name)) this.queue(pathToFileURL(join(dir, name.toString())).href);
        });
        // E.g. the folder was deleted: stop watching it.
        watcher.on('error', () => {
          watcher.close();
          this.watchers.delete(dir);
        });
        this.watchers.set(dir, watcher);
      } catch {
        // missing folder or no watches left
      }
    }
  }

  /** Stops all watchers. */
  dispose(): void {
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    clearTimeout(this.timer);
  }

  /**
   * Queues a change and restarts the settle timer.
   *
   * @param uri - The changed file.
   */
  private queue(uri: string): void {
    this.pending.add(uri);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const uris = [...this.pending];
      this.pending.clear();
      this.onChange(uris);
    }, SETTLE_MS);
  }
}
