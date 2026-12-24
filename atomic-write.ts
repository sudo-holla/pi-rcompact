import {closeSync, fchmodSync, openSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {basename, dirname, join} from "node:path";

/**
 * Write a whole file by staging a sibling temp file and renaming it into
 * place. `rename` is atomic within a filesystem, so an interrupted write
 * (crash, ENOSPC, signal) leaves the PREVIOUS contents intact instead of a
 * truncated file. Truncated `settings.json` is the worst case for this
 * extension: Pi would come back with compaction switched off, silently.
 *
 * Options:
 *  - `mode`: octal mode for the staged file. Defaults to the existing
 *    target's mode, or 0600 when creating. Passing 0o600 forces it.
 *  - `backup`: when true (default) and the target already exists, its
 *    previous bytes are kept in `<target>.bak` immediately before the
 *    rename, so a bad write is recoverable. Only the newest backup is kept.
 *  - `suffix`: extra infix for the temp name, so concurrent writers in the
 *    same directory cannot collide on one staging path.
 *
 * Throws whatever the filesystem throws after cleaning up the staged file.
 */
export function writeFileAtomic(
	target: string,
	contents: string,
	options: {mode?: number; backup?: boolean; suffix?: string} = {},
): void {
	const {backup = true, suffix = `${process.pid}`} = options;
	const existed = existsSync(target);
	const mode = options.mode ?? (existed ? statSync(target).mode & 0o7777 : 0o600);
	const directory = dirname(target);
	if (!existed) mkdirSync(directory, {recursive: true, mode: 0o700});
	// Exclusive staging avoids reusing a stale temp file or following a link.
	const stage = (path: string, bytes: string | Buffer, permissions: number) => {
		const tmp = join(directory, `.${basename(path)}.${suffix}.${randomUUID()}.tmp`);
		const fd = openSync(tmp, "wx", 0o600);
		try {
			try {
				writeFileSync(fd, bytes);
				fchmodSync(fd, permissions & 0o777);
			} finally {
				closeSync(fd);
			}
			return tmp;
		} catch (error) {
			try { unlinkSync(tmp); } catch { /* best effort */ }
			throw error;
		}
	};
	const temporary = stage(target, contents, mode);
	let stagedBackup: string | undefined;
	try {
		if (existed && backup) {
			stagedBackup = stage(target + ".bak", readFileSync(target), 0o600);
			renameSync(stagedBackup, target + ".bak");
			stagedBackup = undefined;
		}
		renameSync(temporary, target);
	} catch (error) {
		for (const path of [temporary, stagedBackup]) {
			if (path) try { unlinkSync(path); } catch { /* best effort */ }
		}
		throw error;
	}
}
