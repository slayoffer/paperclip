import { spawn } from "node:child_process";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { createGzip } from "node:zlib";
import { shellQuote, type SshConnectionConfig } from "./ssh-config.js";
import { createSshAuthArgs } from "./ssh-auth.js";

export async function streamDirectoryToSsh(input: {
  spec: SshConnectionConfig;
  sourceDir: string;
  targetDir: string;
  mode: number;
  excludeArgs?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  if (input.signal?.aborted) {
    throw input.signal.reason instanceof Error ? input.signal.reason : new Error("SSH directory upload aborted");
  }
  const targetDir = input.targetDir.trim();
  if (!targetDir) throw new Error("SSH directory target path is required");
  if (!Number.isInteger(input.mode) || input.mode < 0 || input.mode > 0o777) {
    throw new Error("Invalid SSH directory mode");
  }
  const excludeArgs = input.excludeArgs ?? [];
  for (const arg of excludeArgs) {
    if (!arg.startsWith("--exclude=") || arg.includes("\0")) {
      throw new Error("Invalid SSH directory exclusion argument");
    }
  }
  const sourceStat = await fs.stat(input.sourceDir);
  if (!sourceStat.isDirectory()) throw new Error("SSH directory source must be a directory");

  const auth = await createSshAuthArgs(input.spec);
  const quotedTarget = shellQuote(targetDir);
  const remoteScript =
    `case "$(tar --version 2>/dev/null)" in *"GNU tar"*) set -- --delay-directory-restore ;; *) set -- ;; esac; ` +
    `umask 077; test ! -L ${quotedTarget} && mkdir -p ${quotedTarget} && ` +
    `tar "$@" -xzf - -C ${quotedTarget} && chmod ${input.mode.toString(8)} ${quotedTarget}`;
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(remoteScript)}`,
  ];

  const maxStderr = 16 * 1024;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const tar = spawn(
        "tar",
        [...excludeArgs, "--no-xattrs", "-czf", "-", "-C", input.sourceDir, "."],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        },
      );
      const ssh = spawn("ssh", sshArgs, {
        stdio: ["pipe", "ignore", "pipe"],
      });

      let tarStderr = "";
      let sshStderr = "";
      let tarClosed = false;
      let sshClosed = false;
      let tarCode: number | null = null;
      let sshCode: number | null = null;
      let settled = false;

      const terminateChildren = () => {
        try { tar.kill("SIGTERM"); } catch {}
        try { ssh.kill("SIGTERM"); } catch {}
        if (!killEscalation) {
          killEscalation = setTimeout(() => {
            try { tar.kill("SIGKILL"); } catch {}
            try { ssh.kill("SIGKILL"); } catch {}
          }, 5_000);
          killEscalation.unref?.();
        }
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        terminateChildren();
        reject(error);
      };

      const maybeFinish = () => {
        if (settled || !tarClosed || !sshClosed) return;
        if (sshCode !== 0) {
          settled = true;
          reject(new Error(sshStderr.trim() || `ssh exited with code ${sshCode ?? -1}`));
          return;
        }
        if (tarCode !== 0) {
          settled = true;
          reject(new Error(tarStderr.trim() || `tar exited with code ${tarCode ?? -1}`));
          return;
        }
        settled = true;
        resolve();
      };

      const timeoutMs = input.timeoutMs ?? 300_000;
      if (timeoutMs > 0) {
        timer = setTimeout(() => fail(new Error("SSH directory upload timed out")), timeoutMs);
      }

      if (input.signal) {
        onAbort = () => {
          const reason = input.signal?.reason;
          fail(reason instanceof Error ? reason : new Error("SSH directory upload aborted"));
        };
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      tar.stderr?.on("data", (chunk) => {
        if (tarStderr.length < maxStderr) tarStderr += String(chunk).slice(0, maxStderr - tarStderr.length);
      });
      ssh.stderr?.on("data", (chunk) => {
        if (sshStderr.length < maxStderr) sshStderr += String(chunk).slice(0, maxStderr - sshStderr.length);
      });
      ssh.stdin?.on("error", () => {});
      tar.stdout?.on("error", (error) => fail(error));
      tar.on("error", fail);
      ssh.on("error", fail);

      tar.stdout?.pipe(ssh.stdin!);

      const maybeClearEscalation = () => {
        if (tarClosed && sshClosed && killEscalation) {
          clearTimeout(killEscalation);
          killEscalation = undefined;
        }
      };

      tar.on("close", (code, signal) => {
        tarClosed = true;
        tarCode = code;
        maybeClearEscalation();
        if (code !== 0) {
          if (signal === "SIGPIPE" && !sshClosed) return;
          try { ssh.stdin?.end(); } catch {}
          fail(new Error(tarStderr.trim() || `tar exited with code ${code ?? -1}`));
          return;
        }
        maybeFinish();
      });
      ssh.on("close", (code) => {
        sshClosed = true;
        sshCode = code;
        maybeClearEscalation();
        if (code !== 0) {
          fail(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
          return;
        }
        maybeFinish();
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (input.signal && onAbort) input.signal.removeEventListener("abort", onAbort);
    await auth.cleanup();
  }
}

export async function streamFileToSsh(input: {
  spec: SshConnectionConfig;
  sourcePath: string;
  targetPath: string;
  mode: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  if (input.signal?.aborted) {
    throw input.signal.reason instanceof Error ? input.signal.reason : new Error("SSH file upload aborted");
  }
  const targetPath = input.targetPath.trim();
  if (!targetPath || targetPath.endsWith("/") || targetPath === "." || targetPath.includes("\0")) {
    throw new Error("SSH file target path is required");
  }
  if (!Number.isInteger(input.mode) || input.mode < 0 || input.mode > 0o777) {
    throw new Error("Invalid SSH file mode");
  }
  const sourceStat = await fs.stat(input.sourcePath);
  if (!sourceStat.isFile()) throw new Error("SSH file source must be a regular file");

  const auth = await createSshAuthArgs(input.spec);
  const directory = path.posix.dirname(targetPath);
  const quotedDirectory = shellQuote(directory);
  const quotedTarget = shellQuote(targetPath);
  const quotedTempTemplate = shellQuote(path.posix.join(directory, ".paperclip-runner-file.XXXXXX"));
  const remoteScript =
    `umask 077; mkdir -p ${quotedDirectory} && ` +
    `paperclip_stage_file=$(mktemp ${quotedTempTemplate}) && ` +
    `trap 'rm -f "$paperclip_stage_file"' EXIT HUP INT TERM && ` +
    `gzip -dc > "$paperclip_stage_file" && ` +
    `chmod ${input.mode.toString(8)} "$paperclip_stage_file" && ` +
    `[ ! -d ${quotedTarget} ] && mv -f "$paperclip_stage_file" ${quotedTarget}`;
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(remoteScript)}`,
  ];

  const maxStderr = 16 * 1024;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const source = createReadStream(input.sourcePath);
      const gzip = createGzip({ level: 1 });
      const ssh = spawn("ssh", sshArgs, {
        stdio: ["pipe", "ignore", "pipe"],
      });

      let sshStderr = "";
      let gzipEnded = false;
      let stdinFinished = false;
      let settled = false;

      const terminate = () => {
        source.destroy();
        gzip.destroy();
        try { ssh.stdin?.end(); } catch {}
        try { ssh.kill("SIGTERM"); } catch {}
        if (!killEscalation) {
          killEscalation = setTimeout(() => {
            try { ssh.kill("SIGKILL"); } catch {}
          }, 5_000);
          killEscalation.unref?.();
        }
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        terminate();
        reject(error);
      };

      const timeoutMs = input.timeoutMs ?? 300_000;
      if (timeoutMs > 0) {
        timer = setTimeout(() => fail(new Error("SSH file upload timed out")), timeoutMs);
      }

      if (input.signal) {
        onAbort = () => {
          const reason = input.signal?.reason;
          fail(reason instanceof Error ? reason : new Error("SSH file upload aborted"));
        };
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      ssh.stderr?.on("data", (chunk) => {
        if (sshStderr.length < maxStderr) sshStderr += String(chunk).slice(0, maxStderr - sshStderr.length);
      });
      ssh.stdin?.on("error", () => {});
      ssh.stdin?.on("finish", () => {
        stdinFinished = true;
      });
      source.on("error", fail);
      gzip.on("error", fail);
      gzip.on("end", () => {
        gzipEnded = true;
      });
      ssh.on("error", fail);

      source.pipe(gzip).pipe(ssh.stdin!);

      ssh.on("close", (code) => {
        if (killEscalation) {
          clearTimeout(killEscalation);
          killEscalation = undefined;
        }
        if (settled) return;
        if (code !== 0) {
          settled = true;
          source.destroy();
          gzip.destroy();
          reject(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
          return;
        }
        if (!gzipEnded || !stdinFinished) {
          settled = true;
          source.destroy();
          gzip.destroy();
          reject(new Error("SSH file upload ended before transfer completed"));
          return;
        }
        settled = true;
        resolve();
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (input.signal && onAbort) input.signal.removeEventListener("abort", onAbort);
    await auth.cleanup();
  }
}
