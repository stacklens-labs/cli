# Security

Please report vulnerabilities privately through
[GitHub security advisories](https://github.com/stacklens-labs/stacklens-cli/security/advisories/new), not in a public issue.

Every release is built by GitHub Actions from the tagged source. The npm package carries a provenance
statement, and `install.sh` / `install.ps1` check each download against the release's `checksums.txt`
before installing it.
