import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareGitForRelease } from "./git.js";

function git(cwd, ...args) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr || result.error?.message}`);
    return result.stdout.trim();
}

function initRepo(path) {
    mkdirSync(path);
    git(path, "init", "-b", "main");
    git(path, "config", "user.name", "Test User");
    git(path, "config", "user.email", "test@example.com");
    writeFileSync(join(path, "artifact.txt"), "original\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "initial");
}

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "trackpost-git-test-"));
    const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
    const savedProtocol = process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_CONFIG_GLOBAL = join(dir, "global-gitconfig");
    process.env.GIT_ALLOW_PROTOCOL = "file";
    t.after(() => {
        if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
        if (savedProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
        else process.env.GIT_ALLOW_PROTOCOL = savedProtocol;
        rmSync(dir, { recursive: true, force: true });
    });

    const nested = join(dir, "nested-origin");
    const publish = join(dir, "publish-origin");
    const source = join(dir, "source");
    const root = join(dir, "clone");
    initRepo(nested);
    initRepo(publish);
    git(publish, "submodule", "add", nested, "nested");
    git(publish, "commit", "-am", "add nested submodule");
    initRepo(source);
    git(source, "submodule", "add", publish, "publish");
    git(source, "commit", "-am", "add publish submodule");
    git(dir, "clone", source, root);
    return { root, publish: join(root, "publish"), global: process.env.GIT_CONFIG_GLOBAL };
}

test("initializes nested submodules, sets missing global identity, and attaches publish to main", async (t) => {
    const f = fixture(t);
    const answers = ["y", "Release User", "release@example.com", "y"];
    const questions = [];
    await prepareGitForRelease(f.root, f.publish, async (question) => {
        questions.push(question);
        return answers.shift();
    });

    assert.equal(answers.length, 0);
    assert.match(questions[0], /Initialize missing submodules/);
    assert.equal(git(f.root, "config", "--global", "--get", "user.name"), "Release User");
    assert.equal(git(f.root, "config", "--global", "--get", "user.email"), "release@example.com");
    assert.equal(git(f.publish, "branch", "--show-current"), "main");
    assert.equal(
        realpathSync.native(git(join(f.publish, "nested"), "rev-parse", "--show-toplevel")),
        realpathSync.native(join(f.publish, "nested")),
    );
});

test("declining initialization does not initialize submodules or change global identity", async (t) => {
    const f = fixture(t);
    await assert.rejects(prepareGitForRelease(f.root, f.publish, async () => "n"), /initialization declined/);
    assert.match(git(f.root, "submodule", "status", "--recursive"), /^-/);
    assert.equal(existsSync(f.global), false);
});

test("preserves an existing global identity field and prompts only for the missing field", async (t) => {
    const f = fixture(t);
    git(f.root, "config", "--global", "user.name", "Existing User");
    const answers = ["y", "release@example.com", "y"];
    await prepareGitForRelease(f.root, f.publish, async () => answers.shift());
    assert.equal(answers.length, 0);
    assert.equal(git(f.root, "config", "--global", "--get", "user.name"), "Existing User");
    assert.equal(git(f.root, "config", "--global", "--get", "user.email"), "release@example.com");
});

test("initialization failure preserves existing files", async (t) => {
    const f = fixture(t);
    writeFileSync(join(f.publish, "artifact.txt"), "keep this\n");
    await assert.rejects(prepareGitForRelease(f.root, f.publish, async () => "y"), /Failed to initialize submodules/);
    assert.equal(readFileSync(join(f.publish, "artifact.txt"), "utf8"), "keep this\n");
});

test("does not reset an initialized submodule while another is missing", async (t) => {
    const f = fixture(t);
    git(f.root, "submodule", "update", "--init", "--", "publish");
    git(f.publish, "config", "user.name", "Test User");
    git(f.publish, "config", "user.email", "test@example.com");
    writeFileSync(join(f.publish, "artifact.txt"), "new release\n");
    git(f.publish, "add", "artifact.txt");
    git(f.publish, "commit", "-m", "new release");
    const release = git(f.publish, "rev-parse", "HEAD");

    await assert.rejects(prepareGitForRelease(f.root, f.publish, async () => "y"), /different commit/);
    assert.equal(git(f.publish, "rev-parse", "HEAD"), release);
    assert.match(git(f.root, "submodule", "status", "--recursive"), /-.*nested/);
});

test("fast-forwards main to a detached release commit without losing it", async (t) => {
    const f = fixture(t);
    const answers = ["y", "Release User", "release@example.com", "y"];
    await prepareGitForRelease(f.root, f.publish, async () => answers.shift());
    git(f.publish, "config", "user.name", "Test User");
    git(f.publish, "config", "user.email", "test@example.com");
    git(f.publish, "switch", "--detach");
    writeFileSync(join(f.publish, "artifact.txt"), "release\n");
    git(f.publish, "add", "artifact.txt");
    git(f.publish, "commit", "-m", "release");
    const release = git(f.publish, "rev-parse", "HEAD");

    await prepareGitForRelease(f.root, f.publish, async () => "y");
    assert.equal(git(f.publish, "branch", "--show-current"), "main");
    assert.equal(git(f.publish, "rev-parse", "main"), release);
});

test("refuses to switch diverged histories", async (t) => {
    const f = fixture(t);
    const answers = ["y", "Release User", "release@example.com", "y"];
    await prepareGitForRelease(f.root, f.publish, async () => answers.shift());
    git(f.publish, "config", "user.name", "Test User");
    git(f.publish, "config", "user.email", "test@example.com");
    git(f.publish, "switch", "--detach");
    writeFileSync(join(f.publish, "artifact.txt"), "detached\n");
    git(f.publish, "add", "artifact.txt");
    git(f.publish, "commit", "-m", "detached release");
    const detached = git(f.publish, "rev-parse", "HEAD");
    git(f.publish, "switch", "main");
    writeFileSync(join(f.publish, "artifact.txt"), "main\n");
    git(f.publish, "add", "artifact.txt");
    git(f.publish, "commit", "-m", "main update");
    git(f.publish, "switch", "--detach", detached);

    await assert.rejects(prepareGitForRelease(f.root, f.publish, async () => "y"), /have diverged/);
    assert.equal(git(f.publish, "rev-parse", "HEAD"), detached);
    assert.equal(git(f.publish, "branch", "--show-current"), "");
});

test("does not overwrite ignored files when switching to main", async (t) => {
    const f = fixture(t);
    const answers = ["y", "Release User", "release@example.com", "y"];
    await prepareGitForRelease(f.root, f.publish, async () => answers.shift());
    git(f.publish, "config", "user.name", "Test User");
    git(f.publish, "config", "user.email", "test@example.com");
    const original = git(f.publish, "rev-parse", "HEAD");
    writeFileSync(join(f.publish, "generated.txt"), "committed\n");
    git(f.publish, "add", "generated.txt");
    git(f.publish, "commit", "-m", "add generated file");
    git(f.publish, "switch", "--detach", original);
    const excludes = join(f.root, "ignore-test-files");
    writeFileSync(excludes, "generated.txt\n");
    git(f.publish, "config", "core.excludesFile", excludes);
    writeFileSync(join(f.publish, "generated.txt"), "keep this\n");

    await assert.rejects(prepareGitForRelease(f.root, f.publish, async () => "y"), /Failed to switch publish to main/);
    assert.equal(readFileSync(join(f.publish, "generated.txt"), "utf8"), "keep this\n");
    assert.equal(git(f.publish, "rev-parse", "HEAD"), original);
});
