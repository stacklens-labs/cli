import { statSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { configDir, configPath, maskKey, permissionIssues, readConfig, resolveAuth, saveProfile } from "../src/config.js";
import { tmpEnv } from "./helpers.js";

describe("config", () => {
  it("writes the file 0600 in a 0700 directory", () => {
    const env = tmpEnv();
    saveProfile("default", { api_key: "sl_abcdefghijklmnopqrstu" }, env);
    expect(statSync(configPath(env)).mode & 0o777).toBe(0o600);
    expect(statSync(configDir(env)).mode & 0o777).toBe(0o700);
    expect(permissionIssues(env)).toEqual([]);
  });
  it("repairs a group-readable file on the next write and reports it before", () => {
    const env = tmpEnv();
    mkdirSync(configDir(env), { recursive: true });
    writeFileSync(configPath(env), "{}");
    chmodSync(configPath(env), 0o644);
    expect(permissionIssues(env).map((p) => p.mode)).toContain("644");
    saveProfile("x", {}, env);
    expect(statSync(configPath(env)).mode & 0o777).toBe(0o600);
  });
  it("env key wins over the profile; profiles are separate", () => {
    const env = tmpEnv();
    saveProfile("default", { api_key: "sl_profileprofileprofile", api_url: "https://api.example.test" }, env);
    saveProfile("work", { api_key: "sl_workworkworkworkwork" }, env);
    expect(resolveAuth(undefined, env)).toMatchObject({ apiKey: "sl_profileprofileprofile", keySource: "profile", apiUrl: "https://api.example.test" });
    expect(resolveAuth("work", env).apiKey).toBe("sl_workworkworkworkwork");
    expect(resolveAuth(undefined, { ...env, STACKLENS_API_KEY: "sl_envenvenvenvenvenv" })).toMatchObject({ keySource: "env", apiKey: "sl_envenvenvenvenvenv" });
    expect(readConfig(env).current_profile).toBe("default");
  });
  it("never prints a whole key", () => {
    expect(maskKey("sl_abcdefghijklmnopqrstuvwxyz")).toBe("sl_abcde…wxyz");
  });
});
