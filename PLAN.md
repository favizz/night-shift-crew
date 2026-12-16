# Checklist: Omega crew improvements

- [x] Fix SonarQube issue S2245 (Math.random in src/github.ts)
- [x] Fix SonarQube issue S7773 (parseInt in src/index.ts)
- [x] Implement robust JSON line logger in src/logger.ts
- [x] Fix log verification for JSON line logger
- [x] Update merge logic in src/sonarqube.ts/fixer.ts with polling
- [x] Implement `closePullRequest` and `addLabel` in src/github.ts
- [x] Implement reuse-PR logic in src/github.ts
- [ ] Write unit tests for merging, closing, and reusing PRs
