import { existsSync, rmSync } from "fs";
import { die } from "./errors.js";
import { ansi, c, logDetail, logInfo, logSuccess, logWarning, releasePrefix } from "./log.js";
import { exec, runChecked } from "./process.js";

export async function prepareGitForRelease(rootDir, publishDir, ask) {
    logInfo("Checking recursive submodule initialization.");
    let submodules = runChecked("git", ["submodule", "status", "--recursive"], { cwd: rootDir }).stdout;
    if (submodules.split(/\r?\n/).some((line) => line.startsWith("U"))) {
        die("Resolve submodule conflicts before publishing.");
    }
    if (submodules.split(/\r?\n/).some((line) => line.startsWith("-"))) {
        if (submodules.split(/\r?\n/).some((line) => line.startsWith("+"))) {
            die(
                "An initialized submodule has a different commit. Initialize missing submodules manually to preserve it.",
            );
        }
        const answer = (await ask("Initialize missing submodules recursively? (y/n): ", "n")).trim().toLowerCase();
        if (answer !== "y") die("Submodule initialization declined.");
        runChecked(
            "git",
            ["submodule", "update", "--init", "--recursive"],
            { cwd: rootDir, stdio: "inherit" },
            "Failed to initialize submodules. Check for existing files or repository access problems.",
        );
        submodules = runChecked("git", ["submodule", "status", "--recursive"], { cwd: rootDir }).stdout;
        if (submodules.split(/\r?\n/).some((line) => line.startsWith("-") || line.startsWith("U"))) {
            die("Submodules are still uninitialized or conflicted.");
        }
    }

    if (!existsSync(publishDir)) die("Publish submodule directory is missing.");
    const publishPrefix = runChecked(
        "git",
        ["rev-parse", "--show-prefix"],
        { cwd: publishDir },
        "Publish submodule is not initialized.",
    ).stdout.trim();
    if (publishPrefix) {
        die("Publish submodule is not initialized; its directory resolves to a different Git repository.");
    }
    logSuccess("Recursive submodules are initialized.\n");

    logInfo("Checking global Git identity.");
    for (const [key, label] of [
        ["user.name", "name"],
        ["user.email", "email"],
    ]) {
        const result = exec("git", ["config", "--global", "--get", key], { cwd: rootDir });
        if (result.status !== 0 && result.status !== 1) {
            die(
                `Failed to read global Git ${key}: ${result.stderr?.trim() || result.error?.message || "unknown error"}`,
            );
        }
        if (!result.stdout?.trim()) {
            const value = (await ask(`Enter global Git ${label}: `)).trim();
            if (!value) die(`Global Git ${key} cannot be empty.`);
            runChecked("git", ["config", "--global", key, value], { cwd: rootDir }, `Failed to set global Git ${key}.`);
        }
    }
    logSuccess("Global Git identity is configured.\n");

    for (const [name, cwd] of [
        ["root", rootDir],
        ["publish", publishDir],
    ]) {
        await ensureMainBranch(name, cwd, ask);
    }
}

async function ensureMainBranch(name, cwd, ask) {
    const branchResult = exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd });
    if (branchResult.status !== 0 && branchResult.status !== 1) {
        die(
            `Failed to determine ${name} branch: ${branchResult.stderr?.trim() || branchResult.error?.message || "unknown error"}`,
        );
    }
    const branch = branchResult.status === 0 ? branchResult.stdout.trim() : null;
    if (branch === "main") {
        logSuccess(`${name} repository is on main.`);
        return;
    }

    const head = runChecked("git", ["rev-parse", "--verify", "HEAD"], { cwd }).stdout.trim();
    const status = runChecked("git", ["status", "--porcelain", "--untracked-files=all"], { cwd }).stdout;
    if (status.trim())
        die(`${name} repository has uncommitted changes. Commit or stash them before switching branches.`);

    const localMain = exec("git", ["show-ref", "--verify", "--quiet", "refs/heads/main"], { cwd });
    if (localMain.status !== 0 && localMain.status !== 1) die(`Failed to check the ${name} main branch.`);
    const mainRef = localMain.status === 0 ? "refs/heads/main" : "refs/remotes/origin/main";
    const main = exec("git", ["rev-parse", "--verify", mainRef], { cwd });
    if (main.status !== 0) die(`Cannot find ${name} main or origin/main. Fetch or create main before publishing.`);

    const currentIsAncestor = exec("git", ["merge-base", "--is-ancestor", head, mainRef], { cwd });
    const mainIsAncestor = exec("git", ["merge-base", "--is-ancestor", mainRef, head], { cwd });
    if (![0, 1].includes(currentIsAncestor.status) || ![0, 1].includes(mainIsAncestor.status)) {
        die(`Failed to compare ${name} HEAD with main.`);
    }
    if (currentIsAncestor.status !== 0 && mainIsAncestor.status !== 0) {
        die(`${name} HEAD and main have diverged. Resolve the branch history manually before publishing.`);
    }

    const advance = currentIsAncestor.status !== 0;
    const current = branch ? `branch ${branch}` : "detached HEAD";
    const action = advance ? "switch to main and fast-forward it to the current commit" : "switch to main";
    const answer = (await ask(`${name} is on ${current}. ${action}? (y/n): `, "n")).trim().toLowerCase();
    if (answer !== "y") die(`${name} branch correction declined.`);

    runChecked(
        "git",
        localMain.status === 0
            ? ["switch", "--no-overwrite-ignore", "--no-recurse-submodules", "main"]
            : ["switch", "--no-overwrite-ignore", "--no-recurse-submodules", "--track", "-c", "main", "origin/main"],
        { cwd, stdio: "inherit" },
        `Failed to switch ${name} to main.`,
    );
    if (advance) {
        runChecked(
            "git",
            ["-c", "submodule.recurse=false", "merge", "--ff-only", "--no-overwrite-ignore", head],
            { cwd, stdio: "inherit" },
            `Failed to fast-forward ${name} main.`,
        );
    }
    logSuccess(`${name} repository is on main.`);
}

export function captureCheckpoint(rootDir, publishDir) {
    const rootShaResult = exec("git", ["rev-parse", "HEAD"], { cwd: rootDir });
    const rootBranchResult = exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: rootDir });
    const publishShaResult = exec("git", ["rev-parse", "HEAD"], { cwd: publishDir });
    const publishBranchResult = exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: publishDir });

    if (rootShaResult.status !== 0) die("Failed to capture root repository HEAD for checkpoint.");
    if (publishShaResult.status !== 0) die("Failed to capture publish repository HEAD for checkpoint.");

    const checkpoint = {
        rootSha: rootShaResult.stdout.trim(),
        rootBranch: rootBranchResult.stdout.trim() || "main",
        publishSha: publishShaResult.stdout.trim(),
        publishBranch: publishBranchResult.stdout.trim() || "main",
    };

    logDetail("checkpointRootSha", checkpoint.rootSha.slice(0, 8));
    logDetail("checkpointPublishSha", checkpoint.publishSha.slice(0, 8));
    logSuccess("Checkpoint captured.");
    return checkpoint;
}

export function rollback(state) {
    if (state.rolledBack) return;
    state.rolledBack = true;

    const { rootDir, publishDir, checkpoint, tag } = state;
    if (!checkpoint) {
        logWarning("No checkpoint available; skipping rollback.");
        return;
    }

    console.error(`\n${releasePrefix(ansi.red)} ${c("Rolling back to checkpoint...", ansi.bold, ansi.red)}`);

    // Best-effort remote cleanup in reverse order of operations performed
    if (state.releaseCreated && tag) {
        logInfo(`Rollback: deleting GitHub release ${tag}.`);
        const r = exec("gh", ["release", "delete", tag, "--yes"], { cwd: publishDir });
        if (r.status === 0) logSuccess(`Rollback: deleted release ${tag}.`);
        else logWarning(`Rollback: could not delete release ${tag}. Delete it manually at GitHub.`);
    }

    if (state.tagPushed && tag) {
        logInfo(`Rollback: deleting remote tag ${tag}.`);
        const r = exec("git", ["push", "--delete", "origin", tag], { cwd: publishDir });
        if (r.status === 0) logSuccess(`Rollback: deleted remote tag ${tag}.`);
        else logWarning(`Rollback: could not delete remote tag ${tag}. Delete it manually.`);
    }

    if (state.publishMainPushed) {
        logInfo(`Rollback: restoring remote publish/${checkpoint.publishBranch} to checkpoint.`);
        const r = exec(
            "git",
            ["push", "origin", `${checkpoint.publishSha}:refs/heads/${checkpoint.publishBranch}`, "--force"],
            { cwd: publishDir },
        );
        if (r.status === 0) logSuccess("Rollback: restored remote publish branch.");
        else logWarning("Rollback: could not restore remote publish branch. Force-push manually.");
    }

    if (state.rootMainPushed) {
        logInfo(`Rollback: restoring remote root/${checkpoint.rootBranch} to checkpoint.`);
        const r = exec(
            "git",
            ["push", "origin", `${checkpoint.rootSha}:refs/heads/${checkpoint.rootBranch}`, "--force"],
            { cwd: rootDir },
        );
        if (r.status === 0) logSuccess("Rollback: restored remote root branch.");
        else logWarning("Rollback: could not restore remote root branch. Force-push manually.");
    }

    // Local hard reset — safe because repos were verified clean before any mutations
    logInfo("Rollback: resetting publish repository to checkpoint.");
    const rp = exec("git", ["reset", "--hard", checkpoint.publishSha], { cwd: publishDir });
    if (rp.status === 0) logSuccess("Rollback: publish repository reset.");
    else logWarning("Rollback: could not reset publish repository.");

    logInfo("Rollback: resetting root repository to checkpoint.");
    const rr = exec("git", ["reset", "--hard", checkpoint.rootSha], { cwd: rootDir });
    if (rr.status === 0) logSuccess("Rollback: root repository reset.");
    else logWarning("Rollback: could not reset root repository.");

    // Remove local tag if it exists
    if (tag) {
        const tagCheck = exec("git", ["tag", "-l", tag], { cwd: publishDir });
        if (tagCheck.stdout.trim() === tag) {
            logInfo(`Rollback: deleting local tag ${tag}.`);
            const rt = exec("git", ["tag", "-d", tag], { cwd: publishDir });
            if (rt.status === 0) logSuccess(`Rollback: deleted local tag ${tag}.`);
            else logWarning(`Rollback: could not delete local tag ${tag}.`);
        }
    }

    // Remove draft file if it still exists
    if (state.draftPath && existsSync(state.draftPath)) {
        try {
            rmSync(state.draftPath);
        } catch {
            /* ignore */
        }
    }

    console.error(`${releasePrefix(ansi.yellow)} ${c("Rollback complete.", ansi.yellow)}\n`);
}

export function commitTagAndRelease({
    publishDir,
    assetPaths,
    tag,
    title,
    commitBody,
    draftPath,
    force,
    rollbackState: rs,
}) {
    logInfo("Copying build output into publish repository.");

    runChecked(
        "git",
        ["add", "."],
        { cwd: publishDir, stdio: "pipe", encoding: "utf8" },
        "Failed to stage publish repo changes.",
    );

    runChecked(
        "git",
        ["commit", "-m", `release ${title}`, "-m", commitBody],
        { cwd: publishDir, stdio: "pipe", encoding: "utf8" },
        "Failed to commit publish repo release changes.",
    );

    const headResult = exec("git", ["rev-parse", "HEAD"], { cwd: publishDir });
    if (headResult.status === 0) logDetail("publishHeadSha", headResult.stdout.trim() + "\n");

    runChecked(
        "git",
        ["tag", ...(force ? ["-f"] : []), tag],
        { cwd: publishDir, stdio: "pipe", encoding: "utf8" },
        `Failed to ${force ? "update" : "create"} tag.`,
    );

    runChecked(
        "git",
        ["push", "origin", "main", ...(force ? ["--force"] : [])],
        { cwd: publishDir, stdio: "pipe", encoding: "utf8" },
        "Failed to push publish repo main branch.",
    );
    if (rs) rs.publishMainPushed = true;

    runChecked(
        "git",
        ["push", "origin", tag, ...(force ? ["--force"] : [])],
        { cwd: publishDir, stdio: "pipe", encoding: "utf8" },
        "Failed to push release tag.",
    );
    if (rs) rs.tagPushed = true;

    runChecked(
        "gh",
        ["release", "create", tag, ...assetPaths, "--title", title, "--notes-file", draftPath],
        { cwd: publishDir, stdio: "pipe", encoding: "utf8" },
        "Failed to create release.",
    );
    if (rs) rs.releaseCreated = true;
}
