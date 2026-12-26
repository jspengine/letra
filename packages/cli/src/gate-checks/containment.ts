/**
 * ITEM-172 AC7: starts a gate command so that everything it starts can be ended
 * later, even a process whose parent already ended or that opened a session of its
 * own. Ending only the process group, or the tree `taskkill` can still see, misses both.
 *
 * - Windows: the command starts inside a job object, which every descendant joins and
 *   none can leave. Node has no call for that, so a hidden PowerShell holds the job:
 *   when it ends, Windows ends the job.
 * - Linux: the command is a "child subreaper", so an orphan of its tree becomes its
 *   child instead of init's, and the tree is always complete. Perl makes the call and
 *   then becomes the command (same process).
 * - Elsewhere (macOS) neither exists: the process group is all there is.
 *
 * What stays outside: a process the command asks another service to start (Task
 * Scheduler, systemd, Docker), and one that runs as another user (sudo).
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface Launch {
	file: string;
	args: string[];
	options: SpawnOptions;
	/** Printed on its own line before the command starts; what follows is the command's output. */
	ready?: string;
}

export interface WindowsCommand {
	file: string;
	args: string[];
	/** The arguments are already a command line (cmd.exe). */
	verbatim?: boolean;
}

/** One argument the way Windows programs read it back (CommandLineToArgvW). */
function quoteWindows(argument: string): string {
	if (argument !== "" && !/[\s"]/.test(argument)) return argument;
	return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

const JOB = `
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
public static class LetraGateJob {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo { public int cb; public string reserved, desktop, title; public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, cbReserved2; public IntPtr reserved2, input, output, error; }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct Limits { public long processTime, jobTime; public uint flags; public UIntPtr minSet, maxSet; public uint active; public UIntPtr affinity; public uint priority, scheduling; public ulong io1, io2, io3, io4, io5, io6; public UIntPtr processMemory, jobMemory, peakProcess, peakJob; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string file, StringBuilder line, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr environment, string folder, ref StartupInfo startup, out ProcessInfo info);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint time);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern void ExitProcess(uint code);
  const uint KillOnClose = 0x2000, Suspended = 0x4;
  static Exception Last() { return new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
  static bool Limit(IntPtr job, uint flags) { var limits = new Limits(); limits.flags = flags; return SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))); }
  static void Say(string text) { var bytes = new UTF8Encoding(false).GetBytes(text + "\\n"); var o = Console.OpenStandardOutput(); o.Write(bytes, 0, bytes.Length); o.Flush(); }
  public static void Run(string ready, string file, string line, string modules) {
    Environment.SetEnvironmentVariable("PSModulePath", modules);
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero || !Limit(job, KillOnClose)) throw Last();
    var startup = new StartupInfo(); startup.cb = Marshal.SizeOf(typeof(StartupInfo)); startup.flags = 0x100;
    startup.input = GetStdHandle(-10); startup.output = GetStdHandle(-11); startup.error = GetStdHandle(-12);
    ProcessInfo info;
    if (!CreateProcessW(file, new StringBuilder(line, 32768), IntPtr.Zero, IntPtr.Zero, true, Suspended, IntPtr.Zero, null, ref startup, out info)) throw Last();
    if (!AssignProcessToJobObject(job, info.process)) { var error = Last(); TerminateProcess(info.process, 1); throw error; }
    Say(ready);
    ResumeThread(info.thread);
    WaitForSingleObject(info.process, 0xFFFFFFFF);
    uint code; GetExitCodeProcess(info.process, out code);
    Limit(job, 0);
    ExitProcess(code);
  }
}`;

/** `ready` alone means started; `ready` followed by text on the same line is why it did not start. */
export function windowsLaunch(
	command: WindowsCommand,
	env: NodeJS.ProcessEnv,
	ready: string,
): Launch {
	const line = [
		quoteWindows(command.file),
		...(command.verbatim ? command.args : command.args.map(quoteWindows)),
	].join(" ");
	const modules = env[Object.keys(env).find((key) => key.toUpperCase() === "PSMODULEPATH") ?? ""];
	const text = (value: string) =>
		`[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, "utf8").toString("base64")}'))`;
	// No cmdlet: PowerShell 7 leaves a PSModulePath that Windows PowerShell cannot load modules from.
	const script = `$ErrorActionPreference = 'Stop'
try {
  $options = New-Object CodeDom.Compiler.CompilerParameters
  $options.GenerateInMemory = $true
  [void]$options.ReferencedAssemblies.Add('System.dll')
  $built = (New-Object Microsoft.CSharp.CSharpCodeProvider).CompileAssemblyFromSource($options, ${text(JOB)})
  if ($built.Errors.HasErrors) { throw $built.Errors[0].ToString() }
  [void]$built.CompiledAssembly.GetType('LetraGateJob').GetMethod('Run').Invoke($null, [object[]]@('${ready}', ${text(command.file)}, ${text(line)}, ${modules === undefined ? "$null" : text(modules)}))
} catch {
  $problem = $_.Exception
  while ($problem.InnerException) { $problem = $problem.InnerException }
  $bytes = [Text.Encoding]::UTF8.GetBytes('${ready}' + ($problem.Message -replace '\\s+', ' ') + [char]10)
  $out = [Console]::OpenStandardOutput(); $out.Write($bytes, 0, $bytes.Length); $out.Flush()
  [Environment]::Exit(1)
}`;
	return {
		file: join(
			process.env.SystemRoot ?? "C:\\Windows",
			"System32",
			"WindowsPowerShell",
			"v1.0",
			"powershell.exe",
		),
		args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
		options: { windowsHide: true },
		ready,
	};
}

/** The program the way execvp looks for it, or null. */
function findPosixProgram(program: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
	const candidates = program.includes("/")
		? [isAbsolute(program) ? program : join(cwd, program)]
		: (env.PATH ?? "/usr/bin:/bin")
				.split(":")
				.map((folder) => join(resolve(cwd, folder), program));
	for (const candidate of candidates)
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// Not here.
		}
	return null;
}

const PERL = "/usr/bin/perl";
/** prctl(2) by architecture; PR_SET_CHILD_SUBREAPER is 36. */
const PRCTL: Record<string, number> = { x64: 157, arm64: 167 };
const BECOME = `my ($call, $ready, $file, @run) = @ARGV;
delete $ENV{PERL_BADLANG} if $ENV{PERL_BADLANG} eq "letra";
$| = 1;
if (syscall($call + 0, 36, 1, 0, 0, 0) != 0) { print "$ready$!\\n"; exit 1; }
print "$ready\\n";
exec { $file } @run;
print STDERR "$!\\n";
exit 126;`;

/** A launch, or the reason there is none. */
export function posixLaunch(
	command: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	ready: string,
): Launch | string {
	const [program, ...args] = command as [string, ...string[]];
	const file = findPosixProgram(program, cwd, env);
	if (!file) return `O programa "${program}" não foi encontrado no PATH.`;
	const options: SpawnOptions = { detached: true };
	if (process.platform !== "linux") return { file: program, args, options };
	const call = PRCTL[process.arch];
	if (call === undefined || !existsSync(PERL))
		return "No Linux, o Letra precisa do Perl (/usr/bin/perl), em x64 ou arm64, para garantir que encerra tudo o que o comando iniciar.";
	return {
		file: PERL,
		args: ["-e", BECOME, "--", String(call), ready, file, program, ...args],
		options: {
			...options,
			env: env.PERL_BADLANG === undefined ? { ...env, PERL_BADLANG: "letra" } : env,
		},
		ready,
	};
}

/** Live processes and their parents, from /proc. */
function linuxParents(): Map<number, number> {
	const parents = new Map<number, number>();
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		try {
			const stat = readFileSync(`/proc/${name}/stat`, "utf8");
			const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (state !== "Z" && state !== "X") parents.set(Number(name), Number(parent));
		} catch {
			// It ended meanwhile.
		}
	}
	return parents;
}

function signal(pid: number, name: NodeJS.Signals): void {
	try {
		process.kill(pid, name);
	} catch {
		// It ended meanwhile, or it runs as another user.
	}
}

/**
 * Stops the whole tree before killing it: a stopped process starts nothing, so the
 * search ends, and the command stays alive to keep its orphans until the last one is found.
 */
function killLinuxTree(root: number): void {
	const tree = new Set<number>([root]);
	signal(root, "SIGSTOP");
	for (let found = true; found; ) {
		found = false;
		const parents = linuxParents();
		for (let grew = true; grew; ) {
			grew = false;
			for (const [pid, parent] of parents)
				if (tree.has(parent) && !tree.has(pid)) {
					tree.add(pid);
					signal(pid, "SIGSTOP");
					grew = true;
					found = true;
				}
		}
	}
	for (const pid of tree) signal(pid, "SIGKILL");
}

/** Ends the command and everything below it; nothing else. The command must still be running. */
export function killTree(child: ChildProcess): void {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	// On Windows this ends the holder of the job, and the job with it.
	if (process.platform === "win32") {
		child.kill("SIGKILL");
		return;
	}
	if (process.platform === "linux") killLinuxTree(child.pid);
	// The child leads its own process group (`detached`), so the group is only its tree.
	signal(-child.pid, "SIGKILL");
}
