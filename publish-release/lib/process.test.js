import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { openEditor } from "./process.js";

test("opens release notes through the Windows CLI with the original path", { skip: process.platform !== "win32" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "trackpost-editor-"));
    const originalPath = process.env.PATH;
    const originalOutput = process.env.TRACKPOST_TEST_EDITOR_OUTPUT;
    const output = join(dir, "args.json");
    const draft = join(dir, "space & percent%PATH% !", "draft.md");

    try {
        writeFileSync(
            join(dir, "code.cmd"),
            '@node -e "require(\'node:fs\').writeFileSync(process.env.TRACKPOST_TEST_EDITOR_OUTPUT, JSON.stringify(process.argv.slice(1)))" -- %*\r\n',
        );
        process.env.PATH = `${dir}${delimiter}${originalPath}`;
        process.env.TRACKPOST_TEST_EDITOR_OUTPUT = output;

        openEditor(draft, dir);

        assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), ["-r", "--wait", draft]);
    } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        if (originalOutput === undefined) delete process.env.TRACKPOST_TEST_EDITOR_OUTPUT;
        else process.env.TRACKPOST_TEST_EDITOR_OUTPUT = originalOutput;
        rmSync(dir, { recursive: true, force: true });
    }
});
