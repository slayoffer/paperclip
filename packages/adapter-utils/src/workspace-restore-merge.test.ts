import { promises as fsPromises } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitShallowMetadataError } from "./git-workspace-sync.js";
import {
  captureDirectorySnapshot,
  classifyWorkspaceRestoreFailure,
  describeWorkspaceRestoreFailure,
  withDirectoryMergeLock,
  withDirectoryPublicationLock,
  WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE,
} from "./workspace-restore-merge.js";
import "./workspace-restore-merge.behavior.cases.js";
import "./workspace-directory-lock-root.cases.js";
import "./workspace-directory-lock-diagnostics.cases.js";

describe("workspace publication locks", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("locks absent publications independently while sharing the published target's merge lock", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-publication-lock-"));
    cleanupDirs.push(root);
    const env = { PAPERCLIP_HOME: path.join(root, "home"), PAPERCLIP_INSTANCE_ID: "publication" };
    const first = path.join(root, "first"), second = path.join(root, "second");
    await withDirectoryPublicationLock(first, async canonical => {
      expect(await lstat(first).catch(() => null)).toBeNull();
      await mkdir(canonical);
      await withDirectoryPublicationLock(second, async other => {
        await mkdir(other);
        expect(other).not.toBe(canonical);
      }, env);
      const merge = vi.fn();
      await expect(withDirectoryMergeLock(first, merge, env, undefined, 30)).rejects.toMatchObject({
        code: WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE,
      });
      expect(merge).not.toHaveBeenCalled();
    }, env);
    await withDirectoryMergeLock(first, async canonical => expect(canonical).toBe(await realpath(first)), env);
  });

  it.skipIf(process.platform === "win32")("canonicalizes publication parents and rejects unsafe existing leaves", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-publication-alias-"));
    cleanupDirs.push(root);
    const env = { PAPERCLIP_HOME: path.join(root, "home"), PAPERCLIP_INSTANCE_ID: "publication" };
    const parent = path.join(root, "parent"), alias = path.join(root, "alias");
    await mkdir(parent); await symlink(parent, alias);
    await withDirectoryPublicationLock(path.join(alias, "child"), async canonical => {
      expect(canonical).toBe(path.join(await realpath(parent), "child"));
    }, env);
    await symlink(parent, path.join(parent, "child"));
    await expect(withDirectoryPublicationLock(path.join(alias, "child"), async () => undefined, env)).rejects.toThrow("not a plain directory");
    await rm(path.join(parent, "child")); await writeFile(path.join(parent, "child"), "occupied");
    await expect(withDirectoryPublicationLock(path.join(alias, "child"), async () => undefined, env)).rejects.toThrow("not a plain directory");
  });


describe("workspace restore merge", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe("entries removed by a concurrent writer during capture", () => {
    async function captureWhileRemoving(
      removeAt: "before-lstat" | "after-lstat",
      setup: (rootDir: string) => Promise<string>,
    ) {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
      cleanupDirs.push(rootDir);
      await writeFile(path.join(rootDir, "kept.txt"), "kept");
      const vanishing = await setup(rootDir);
      const lstatSpy = vi.spyOn(fsPromises, "lstat").mockImplementation(async (target, ...rest) => {
        if (target !== vanishing) return lstat(target, ...rest);
        if (removeAt === "before-lstat") await rm(vanishing, { recursive: true, force: true });
        const stats = await lstat(target, ...rest);
        await rm(vanishing, { recursive: true, force: true });
        return stats;
      });
      try {
        return await captureDirectorySnapshot(rootDir, { exclude: [] });
      } finally { lstatSpy.mockRestore(); }
    }

    it("omits a listed file that is renamed away before it is read", async () => {
      const snapshot = await captureWhileRemoving("before-lstat", async (rootDir) => {
        await mkdir(path.join(rootDir, "tests", "runner-e2e"), { recursive: true });
        const temporary = path.join(rootDir, "tests", "runner-e2e", ".paperclip-merge-d3bcd290-dd7e-47bf-b2cd-7d2eb1d2b7f2");
        await writeFile(temporary, "in flight");
        return temporary;
      });

      expect(snapshot.entries.get("kept.txt")).toMatchObject({ kind: "file" });
      expect(snapshot.entries.get("tests/runner-e2e")).toEqual({ kind: "dir" });
      expect(snapshot.entries.has("tests/runner-e2e/.paperclip-merge-d3bcd290-dd7e-47bf-b2cd-7d2eb1d2b7f2")).toBe(false);
    });

    it("omits a file that is removed before its contents are hashed", async () => {
      const snapshot = await captureWhileRemoving("after-lstat", async (rootDir) => {
        const file = path.join(rootDir, "removed.txt");
        await writeFile(file, "removed");
        return file;
      });

      expect(snapshot.entries.get("kept.txt")).toMatchObject({ kind: "file" });
      expect(snapshot.entries.has("removed.txt")).toBe(false);
    });

    it("omits the children of a directory that is removed before it is opened", async () => {
      const snapshot = await captureWhileRemoving("after-lstat", async (rootDir) => {
        const dir = path.join(rootDir, "removed");
        await mkdir(dir);
        await writeFile(path.join(dir, "child.txt"), "child");
        return dir;
      });

      expect(snapshot.entries.get("kept.txt")).toMatchObject({ kind: "file" });
      expect(snapshot.entries.has("removed/child.txt")).toBe(false);
    });

    it("still fails when the capture root itself is missing", async () => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
      cleanupDirs.push(rootDir);

      await expect(captureDirectorySnapshot(path.join(rootDir, "missing"), { exclude: [] }))
        .rejects.toMatchObject({ code: "ENOENT" });
    });

    it("still fails on errors other than a vanished entry", async () => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
      cleanupDirs.push(rootDir);
      const unreadable = path.join(rootDir, "unreadable.txt");
      await writeFile(unreadable, "secret");
      const lstatSpy = vi.spyOn(fsPromises, "lstat").mockImplementation(async (target, ...rest) => {
        if (target === unreadable) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return lstat(target, ...rest);
      });
      try {
        await expect(captureDirectorySnapshot(rootDir, { exclude: [] })).rejects.toMatchObject({ code: "EACCES" });
      } finally { lstatSpy.mockRestore(); }
    });
  });



  describe("classifyWorkspaceRestoreFailure", () => {
    it("keeps invalid metadata distinct from an omittable unsafe archive", () => {
      const error = new GitShallowMetadataError("Invalid Git shallow boundaries /private/source");
      expect(classifyWorkspaceRestoreFailure(error)).toBe("restore_invalid_metadata");
      expect(describeWorkspaceRestoreFailure(classifyWorkspaceRestoreFailure(error))).not.toContain("private");
    });

  });
});

});
