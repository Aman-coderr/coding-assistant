import { agentContext } from "../utils/agentLog.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import * as e2b from "../utils/e2bSandbox.js";

export class ArtifactUnavailable extends Error {}

export function createProjects(directory, storage, sandbox = e2b) {
  const archivePath = id => path.join(directory, `${id}.zip`);

  async function connect(id) {
    const known = sandbox.getSandboxInfo(id);
    if ((!known || Date.parse(known.expiresAt) <= Date.now()) && !await sandbox.reconnectSandbox(id)) {
      throw new ArtifactUnavailable("The temporary build workspace has expired");
    }
  }

  const artifactPrefix = id => `devforge/projects/${id}/`;

  async function retainPreview(id, artifact) {
    try {
      await sandbox.limitPreviewLifetime(id);
      return { ...artifact, sandboxId: id, previewExpiresAt: sandbox.getSandboxInfo(id).expiresAt };
    } catch {
      await sandbox.destroySandbox(id).catch(() => {});
      return artifact;
    }
  }

  return {
    destroySandbox: id => sandbox.destroySandbox(id),
    async backup(buildId, sandboxId, tag) {
      if (!storage) return null;
      const key = `devforge/checkpoints/${buildId}/${tag}.zip`;
      const zip = await sandbox.exportProject(sandboxId);
      await storage.put(key, zip, agentContext()?.signal);
      return { key };
    },
    async restore(buildId, state, backup) {
      if (!storage || !backup.key.startsWith(`devforge/checkpoints/${buildId}/`)) return null;
      const archive = await storage.get(backup.key, agentContext()?.signal);
      const id = await sandbox.createSandbox(state.blueprint.dependencies, state.blueprint.dbSchema, `restore-${randomUUID()}`);
      try {
        await sandbox.importProject(id, archive);
        const snapshot = await sandbox.snapshot(id, "Restore persisted workspace");
        if (!snapshot.success) throw new Error("Unable to create restored workspace snapshot");
        return { sandboxId: id, sandboxMetadata: sandbox.getSandboxInfo(id), lastSnapshotTag: snapshot.tag };
      } catch (error) {
        await sandbox.destroySandbox(id).catch(() => {});
        throw error;
      }
    },
    async complete(buildId, state, signal) {
      const id = state.sandboxId;
      await connect(id);
      const archive = await sandbox.exportProject(id);
      if (storage) {
        const key = `${artifactPrefix(buildId)}${randomUUID()}.zip`;
        await storage.put(key, archive, signal);
        return retainPreview(id, { storage: "r2", key });
      }
      if (directory) {
        await mkdir(directory, { recursive: true });
        const file = archivePath(buildId);
        const staging = `${file}.${randomUUID()}.tmp`;
        try {
          await writeFile(staging, archive, { mode: 0o600, flag: "wx" });
          await rename(staging, file);
        } finally {
          await unlink(staging).catch(() => {});
        }
        return retainPreview(id, { storage: "directory" });
      }
      await sandbox.limitPreviewLifetime(id);
      return { storage: "sandbox", sandboxId: id, expiresAt: sandbox.getSandboxInfo(id).expiresAt };
    },
    async download(build) {
      const artifact = build.artifact;
      if (artifact.storage === "r2") {
        if (!storage || !artifact.key?.startsWith(artifactPrefix(build.id))) throw new ArtifactUnavailable("Persistent project storage is unavailable");
        try {
          return await storage.get(artifact.key);
        } catch (error) {
          if (error.name === "NoSuchKey") throw new ArtifactUnavailable("The stored project archive has expired");
          throw error;
        }
      }
      if (artifact.storage === "directory") {
        if (!directory) throw new ArtifactUnavailable("Project storage is unavailable on this instance");
        try {
          return await readFile(archivePath(build.id));
        } catch (error) {
          if (error.code === "ENOENT") throw new ArtifactUnavailable("The saved archive is unavailable on this instance");
          throw error;
        }
      }
      if (Date.parse(artifact.expiresAt) <= Date.now()) throw new ArtifactUnavailable("The temporary build workspace has expired");
      await connect(artifact.sandboxId);
      return sandbox.exportProject(artifact.sandboxId);
    },
    preview(state, artifact) {
      if (!state.deploymentConfig?.urls) return null;
      return {
        temporary: true,
        services: Object.keys(state.deploymentConfig.urls),
        expiresAt: artifact.previewExpiresAt ?? artifact.expiresAt ?? null,
        access: artifact.sandboxId ? "private" : "ended",
      };
    },
    async previewTarget(build, service) {
      if (!build.preview?.services?.includes(service)) throw new ArtifactUnavailable("Preview service is unavailable");
      if (!build.artifact?.sandboxId || Date.parse(build.preview.expiresAt) <= Date.now()) {
        throw new ArtifactUnavailable("The temporary preview has ended");
      }
      await connect(build.artifact.sandboxId);
      const target = sandbox.privatePreviewTarget(build.artifact.sandboxId, service);
      if (!target.token) throw new ArtifactUnavailable("Private preview access is unavailable");
      return target;
    },
    async discardArtifact(buildId, artifact) {
      if (storage && artifact?.key?.startsWith(artifactPrefix(buildId))) {
        await storage.remove(artifact.key).catch(() => {});
      }
    },
    async cleanup(state, buildId) {
      if (directory && buildId) await unlink(archivePath(buildId)).catch(() => {});
      if (!state?.sandboxId) return;
      try {
        await sandbox.destroySandbox(state.sandboxId);
      } catch {
        // E2B's original timeout remains the fallback if cleanup cannot reach it.
      }
    },
  };
}
