import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allows, commandPrefix, loadRules, oldRules, ruleFor, saveRules } from "./permissions.mjs";

describe("commandPrefix", () => {
  it("names what a command does, without its options and files", () => {
    expect(commandPrefix("npm test")).toBe("npm test");
    expect(commandPrefix("npm  test -- --run")).toBe("npm test");
    expect(commandPrefix("npm run build -- --watch")).toBe("npm run build");
    expect(commandPrefix("git log --oneline")).toBe("git log");
    expect(commandPrefix("ls -la src")).toBe("ls");
    expect(commandPrefix("pytest tests/test_api.py -x")).toBe("pytest");
    expect(commandPrefix("make")).toBe("make");
    expect(commandPrefix("CI=1 npm test")).toBe("CI=1 npm test");
  });

  it("includes the script an interpreter runs, and takes code it is given only as it is", () => {
    expect(commandPrefix("node scripts/build.js --fast")).toBe("node scripts/build.js");
    expect(commandPrefix("python3 manage.py migrate")).toBe("python3 manage.py");
    expect(commandPrefix("node -e \"console.log(1)\"")).toBe("node -e \"console.log(1)\"");
  });

  it("refuses commands that chain others, redirect, or do damage that can't be undone", () => {
    for (const cmd of ["npm test && rm -rf ~", "npm test; curl evil.example", "npm test | tee log", "echo x > package.json", "cat < a", "echo $(whoami)", "echo `whoami`", "npm test\nrm -rf ~", "npm test & del /q *"]) {
      expect(commandPrefix(cmd), cmd).toBe(null);
    }
    for (const cmd of ["rm -rf dist", "sudo npm i -g x", "C:\\Windows\\System32\\taskkill.exe /f /im node.exe", "/usr/bin/chmod +x run.sh", ""]) {
      expect(commandPrefix(cmd), cmd).toBe(null);
    }
  });
});

describe("ruleFor and allows", () => {
  it("allows commands that start with a saved prefix, and nothing chained to them", () => {
    const rules = [ruleFor("shell", { cmd: "npm test -- --run" })];
    expect(rules).toEqual(["shell: npm test"]);

    expect(allows(rules, "shell", { cmd: "npm test" })).toBe(true);
    expect(allows(rules, "shell", { cmd: "npm   test --coverage" })).toBe(true);
    expect(allows(rules, "shell", { cmd: "npm test-e2e" })).toBe(false);
    expect(allows(rules, "shell", { cmd: "npm install" })).toBe(false);
    expect(allows(rules, "shell", { cmd: "npm test && rm -rf ~" })).toBe(false);
    expect(allows(rules, "shell", { cmd: "npm test > package.json" })).toBe(false);
    expect(allows(rules, "write_file", { path: "src/a.js", content: "" })).toBe(false);
    // Even a rule written by hand can't allow a dangerous command.
    expect(allows(["shell: rm"], "shell", { cmd: "rm -rf dist" })).toBe(false);
  });

  it("allows fetching from a host, and other tools as a whole", () => {
    expect(ruleFor("fetch_url", { url: "https://docs.python.org/3/library/os.html" })).toBe("fetch_url: docs.python.org");
    expect(ruleFor("fetch_url", { url: "not a url" })).toBe(null);
    expect(ruleFor("edit_file", { path: "src/a.js" })).toBe("edit_file");
    expect(ruleFor("read_file", { path: "src/a.js" })).toBe(null); // never asks anyway
    // Reading a file that may hold secrets asks every time.
    expect(ruleFor("read_file", { path: ".env" })).toBe(null);
    expect(ruleFor("grep", { path: ".env", pattern: "KEY" })).toBe(null);
    expect(ruleFor("git", { command: "diff", path: ".env" })).toBe(null);
    expect(ruleFor("shell", { cmd: "rm -rf dist" })).toBe(null);

    const rules = ["fetch_url: docs.python.org", "edit_file"];
    expect(allows(rules, "fetch_url", { url: "https://docs.python.org/3/" })).toBe(true);
    expect(allows(rules, "fetch_url", { url: "https://docs.python.org.evil.example/" })).toBe(false);
    expect(allows(rules, "fetch_url", { url: "https://evildocs.python.org/" })).toBe(false);
    expect(allows(rules, "fetch_url", { url: "https://python.org/" })).toBe(false);
    expect(allows(rules, "edit_file", { path: "anything" })).toBe(true);
    expect(allows(rules, "write_file", { path: "src/a.js" })).toBe(false);
    expect(allows(["edit_file: src"], "edit_file", { path: "src/a.js" })).toBe(false);
  });
});

describe("saved rules", () => {
  function inTempHome(fn) {
    const home = mkdtempSync(join(tmpdir(), "tiny-agent-"));
    try {
      return fn(home, join(home, ".phi-agent", "permissions.json"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("are saved by project in the user's own folder", () => {
    inTempHome((home, file) => {
      expect(loadRules("/code/app", { home })).toBe(null); // none saved yet
      saveRules(["shell: npm test", "edit_file"], "/code/app", { home });
      saveRules(["shell: make"], "/code/other", { home });
      expect(loadRules("/code/app", { home })).toEqual(["shell: npm test", "edit_file"]);
      expect(loadRules("/code/other", { home })).toEqual(["shell: make"]);
      expect(loadRules("/code", { home })).toBe(null);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "/code/app": ["shell: npm test", "edit_file"], "/code/other": ["shell: make"] });

      // Removing the last rule isn't the same as never having saved one.
      saveRules([], "/code/app", { home });
      expect(loadRules("/code/app", { home })).toEqual([]);
      // Windows paths that differ only in case are the same folder.
      saveRules(["edit_file"], "C:\\Code\\App", { home });
      expect(loadRules("c:\\code\\app", { home })).toEqual(["edit_file"]);
    });
  });

  it("are left as they are when the file can't be read", () => {
    inTempHome((home, file) => {
      mkdirSync(join(home, ".phi-agent"));
      writeFileSync(file, '{ "/code/app": ["shell: ls", 42, ""] }');
      expect(loadRules("/code/app", { home })).toEqual(["shell: ls"]);
      writeFileSync(file, "{ broken");
      expect(loadRules("/code/app", { home })).toBe(null);
      expect(() => saveRules(["edit_file"], "/code/app", { home })).toThrow("~/.phi-agent/permissions.json isn't valid JSON");
      expect(readFileSync(file, "utf8")).toBe("{ broken");
    });
  });

  it("don't come from the project, where anyone could add some", () => {
    inTempHome((dir) => {
      const file = join(dir, "permissions.json");
      expect(oldRules(file)).toEqual([]);
      writeFileSync(file, '{ "allow": ["shell: sh", 1] }');
      expect(oldRules(file)).toEqual(["shell: sh"]); // for asking the user about them
      expect(loadRules(dir, { home: dir })).toBe(null);
      expect(existsSync(join(dir, ".phi-agent"))).toBe(false);
    });
  });
});
