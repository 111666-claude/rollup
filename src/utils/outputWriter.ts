import type {
	NormalizedOutputOptions,
	OutputBundle,
	RollupDirectoryEntry,
	RollupFileStats,
	RollupFsModule
} from '../rollup/types';
import { error, logFileNameOutsideOutputDirectory, logOutputPathIsDirectory } from './logs';
import { dirname, join, relative, resolve } from './path';

const STAGING_DIRECTORY_PREFIX = '.rollup-staging-';
const BACKUP_DIRECTORY_PREFIX = '.rollup-backup-';

interface OutputFilePlan {
	content: string | Uint8Array;
	fileName: string;
	relativePath: string;
	destination: string;
	existingEntry: RollupFileStats | null;
	stagedPath: string | null;
	backupPath: string | null;
	wasBackedUp: boolean;
	isCommitted: boolean;
}

/**
 * Writes every file of an output bundle through a private staging directory and
 * atomic renames. Destinations are validated against the output root both
 * lexically and against the real filesystem so that `..` segments and
 * symlinked parent directories cannot push files outside the output root.
 * Existing files are moved aside before replacement so that a failure while
 * committing restores the previous version.
 */
export async function writeOutputBundle(
	outputBundle: OutputBundle,
	outputOptions: NormalizedOutputOptions,
	fs: RollupFsModule,
	fileOperationConcurrency: number
): Promise<void> {
	const outputRoot = resolve(outputOptions.dir ?? dirname(outputOptions.file!));
	const runIdentifier = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

	await fs.mkdir(outputRoot, { recursive: true });
	const realOutputRoot = await fs.realpath(outputRoot);
	const stagingDirectory = await fs.mkdtemp(join(outputRoot, STAGING_DIRECTORY_PREFIX));
	const backupDirectory = join(outputRoot, `${BACKUP_DIRECTORY_PREFIX}${runIdentifier}`);

	let plans: OutputFilePlan[] = [];
	try {
		plans = await createOutputFilePlans(outputBundle, outputRoot, realOutputRoot, fs);
		await stageOutputFiles(plans, stagingDirectory, fs, fileOperationConcurrency);
		await commitOutputFiles(plans, backupDirectory, fs);
	} catch (error_: unknown) {
		await rollbackCommittedFiles(plans, fs);
		await removeDirectoryRecursive(stagingDirectory, fs);
		await removeDirectoryRecursive(backupDirectory, fs);
		throw error_;
	}

	// Every commit moved the previous entry into the backup directory, so a
	// successful commit means those backups are obsolete.
	await removeDirectoryRecursive(backupDirectory, fs);
	await removeDirectoryRecursive(stagingDirectory, fs);

	if (outputOptions.clean) {
		await removeStaleOutputFiles(outputRoot, plans, fs);
	}
}

async function createOutputFilePlans(
	outputBundle: OutputBundle,
	outputRoot: string,
	realOutputRoot: string,
	fs: RollupFsModule
): Promise<OutputFilePlan[]> {
	const realParentDirectories = new Map<string, string>();
	const plans: OutputFilePlan[] = [];

	for (const outputFile of Object.values(outputBundle)) {
		const fileName = outputFile.fileName;
		const destination = resolve(outputRoot, fileName);

		if (!isPathContainedWithin(outputRoot, destination)) {
			return error(logFileNameOutsideOutputDirectory(fileName));
		}

		const relativePath = relative(outputRoot, destination);
		const parentDirectory = dirname(destination);
		await fs.mkdir(parentDirectory, { recursive: true });

		let realParentDirectory = realParentDirectories.get(parentDirectory);
		if (realParentDirectory === undefined) {
			realParentDirectory = await fs.realpath(parentDirectory);
			realParentDirectories.set(parentDirectory, realParentDirectory);
		}
		if (!isPathContainedWithin(realOutputRoot, realParentDirectory)) {
			return error(logFileNameOutsideOutputDirectory(fileName));
		}

		const existingEntry = await getExistingFileStats(destination, fs);
		if (existingEntry?.isDirectory() && !existingEntry.isSymbolicLink()) {
			return error(logOutputPathIsDirectory(fileName));
		}

		plans.push({
			backupPath: null,
			content: outputFile.type === 'asset' ? outputFile.source : outputFile.code,
			destination,
			existingEntry,
			fileName,
			isCommitted: false,
			relativePath,
			stagedPath: null,
			wasBackedUp: false
		});
	}

	return plans;
}

async function stageOutputFiles(
	plans: OutputFilePlan[],
	stagingDirectory: string,
	fs: RollupFsModule,
	concurrency: number
): Promise<void> {
	await mapWithConcurrency(plans, concurrency, async plan => {
		const stagedPath = join(stagingDirectory, plan.relativePath);
		await fs.mkdir(dirname(stagedPath), { recursive: true });
		await fs.writeFile(stagedPath, plan.content);
		plan.stagedPath = stagedPath;
	});
}

async function commitOutputFiles(
	plans: OutputFilePlan[],
	backupDirectory: string,
	fs: RollupFsModule
): Promise<void> {
	for (const plan of plans) {
		try {
			if (plan.existingEntry !== null) {
				plan.backupPath = join(backupDirectory, plan.relativePath);
				await fs.mkdir(dirname(plan.backupPath), { recursive: true });
				await fs.rename(plan.destination, plan.backupPath);
				plan.wasBackedUp = true;
			}
			await fs.rename(plan.stagedPath!, plan.destination);
			plan.isCommitted = true;
		} catch (commitError) {
			await restorePlan(plan, fs);
			throw commitError;
		}
	}
}

async function restorePlan(plan: OutputFilePlan, fs: RollupFsModule): Promise<void> {
	if (plan.isCommitted) {
		if (plan.backupPath !== null) {
			await fs.rename(plan.backupPath, plan.destination);
		} else {
			await fs.unlink(plan.destination);
		}
		plan.isCommitted = false;
		return;
	}
	if (plan.wasBackedUp && plan.backupPath !== null) {
		await fs.rename(plan.backupPath, plan.destination);
		plan.wasBackedUp = false;
	}
}

async function rollbackCommittedFiles(plans: OutputFilePlan[], fs: RollupFsModule): Promise<void> {
	for (const plan of [...plans].reverse()) {
		if (plan.isCommitted || plan.wasBackedUp) {
			await restorePlan(plan, fs);
		}
	}
}

async function removeStaleOutputFiles(
	outputRoot: string,
	plans: OutputFilePlan[],
	fs: RollupFsModule
): Promise<void> {
	const managedRelativePaths = new Set(plans.map(plan => plan.relativePath));
	await reconcileDirectory(outputRoot, '', managedRelativePaths, fs);
}

async function reconcileDirectory(
	directory: string,
	relativeDirectory: string,
	managedRelativePaths: ReadonlySet<string>,
	fs: RollupFsModule
): Promise<void> {
	const entries = await fs.readdir(directory, { withFileTypes: true });
	for (const entry of entries) {
		const relativePath =
			relativeDirectory === '' ? entry.name : join(relativeDirectory, entry.name);
		if (managedRelativePaths.has(relativePath)) {
			continue;
		}
		const entryPath = join(directory, entry.name);
		if (entry.isSymbolicLink() || entry.isFile()) {
			await fs.unlink(entryPath);
		} else if (entry.isDirectory()) {
			await reconcileDirectory(entryPath, relativePath, managedRelativePaths, fs);
			// Remove the directory only if it no longer contains managed files;
			// ENOTEMPTY is expected when it does and is ignored.
			await fs.rmdir(entryPath).catch((error_: unknown) => {
				if (!isDirectoryNotEmptyError(error_)) throw error_;
			});
		}
	}
}

async function removeDirectoryRecursive(directory: string, fs: RollupFsModule): Promise<void> {
	let entries: RollupDirectoryEntry[];
	try {
		entries = await fs.readdir(directory, { withFileTypes: true });
	} catch (error_: unknown) {
		if (isNotFoundError(error_)) return;
		throw error_;
	}
	for (const entry of entries) {
		const entryPath = join(directory, entry.name);
		if (entry.isSymbolicLink() || entry.isFile()) {
			await fs.unlink(entryPath);
		} else if (entry.isDirectory()) {
			await removeDirectoryRecursive(entryPath, fs);
		}
	}
	await fs.rmdir(directory).catch((error_: unknown) => {
		if (!isNotFoundError(error_)) throw error_;
	});
}

async function getExistingFileStats(
	path: string,
	fs: RollupFsModule
): Promise<RollupFileStats | null> {
	try {
		return await fs.lstat(path);
	} catch (error_: unknown) {
		if (isNotFoundError(error_)) return null;
		throw error_;
	}
}

function isPathContainedWithin(directory: string, candidate: string): boolean {
	if (candidate === directory) {
		return true;
	}
	const relativePath = relative(directory, candidate);
	if (relativePath === '' || isAbsolutePath(relativePath)) {
		return false;
	}
	return relativePath.split(/[/\\]/).every(segment => segment !== '..');
}

function isAbsolutePath(path: string): boolean {
	return /^(?:\/|(?:[A-Za-z]:)?[/\\])/.test(path);
}

function isNotFoundError(error_: unknown): boolean {
	return (
		typeof error_ === 'object' &&
		error_ !== null &&
		'code' in error_ &&
		(error_ as { code?: unknown }).code === 'ENOENT'
	);
}

function isDirectoryNotEmptyError(error_: unknown): boolean {
	return (
		typeof error_ === 'object' &&
		error_ !== null &&
		'code' in error_ &&
		['ENOTEMPTY', 'EEXIST'].includes((error_ as { code?: unknown }).code as string)
	);
}

async function mapWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<void>
): Promise<void> {
	const concurrencyLimit = Number.isFinite(concurrency) ? concurrency : items.length;
	const workerCount = Math.max(1, Math.min(concurrencyLimit, items.length));
	let nextIndex = 0;
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < items.length) {
				const index = nextIndex++;
				await worker(items[index], index);
			}
		})
	);
}
