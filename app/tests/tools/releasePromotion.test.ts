import { readFileSync } from 'node:fs';

const publishStep = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8')
  .split('      - name: Publish GitHub Release')[1] ?? '';

it('requires an existing release to still be a prerelease before replacing its assets or notes', () => {
  expect(publishStep).toMatch(/if is_prerelease="\$\(gh release view "\$GITHUB_REF_NAME" --json isPrerelease --jq '\.isPrerelease'\)"; then\s+if \[ "\$is_prerelease" != 'true' \]; then\s+echo [^\n]+\s+exit 1\s+fi\s+gh release upload/);
  expect(publishStep).toMatch(/gh release upload "\$GITHUB_REF_NAME" release-assets\/\* --clobber[\s\S]*?gh release edit "\$GITHUB_REF_NAME" --notes-file release-notes\/notes\.md/);
});

it('publishes a newly tagged build as a prerelease awaiting promotion', () => {
  expect(publishStep).toMatch(/gh release create "\$GITHUB_REF_NAME" release-assets\/\* --verify-tag --prerelease\b/);
});
