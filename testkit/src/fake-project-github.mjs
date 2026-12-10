/** FR-GIT-006: deterministic non-secret native gateway fake. */
export class FakeProjectGitHubGateway {
  availability = "available";
  cliAccountState = { status: "available", accountId: "123", accountLogin: "example" };
  defaultBranch = "main";
  calls = [];
  catalog = [];
  result = { content: [{ type: "text", text: "upstream result" }] };

  /** Return the configured detached CLI account observation. */
  async cliAccount() { return structuredClone(this.cliAccountState); }

  /** Compare configured CLI account identity when applicable, otherwise return scripted availability. */
  async metadata(input) {
    if (this.availability !== "available" || input?.authentication !== "githubCli") return this.availability;
    if (this.cliAccountState.status === "unavailable") return "unavailable";
    return this.cliAccountState.status === "available" && input.accountId === this.cliAccountState.accountId &&
      input.accountLogin.toLowerCase() === this.cliAccountState.accountLogin.toLowerCase() ? "available" : "credentialUnavailable";
  }

  /** Record repository verification and reject a changed CLI account before returning the scripted default branch. */
  async verify(input) {
    this.calls.push({ operation: "verify", ...structuredClone(input) });
    if (input.authentication === "githubCli" && await this.metadata(input) !== "available") throw new Error("GITHUB_CLI_ACCOUNT_CHANGED");
    return { defaultBranch: this.defaultBranch };
  }

  /** Record discovery and return the detached configured tool catalog. */
  async listTools(input) { this.calls.push({ operation: "listTools", ...structuredClone(input) }); return structuredClone(this.catalog); }

  /** Record the tool request, await the optional test hook, and return the detached result. */
  async call(input) { this.calls.push({ operation: "call", ...structuredClone(input) }); await this.onCall?.(); return structuredClone(this.result); }
}
