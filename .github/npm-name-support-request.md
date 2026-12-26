# npm package-name support request (ready to send)

Send this to `support@npmjs.com` from the maintainer's npm account email.
Keep `package.json#name` as `mushiki` while the request is pending.

---

**Subject:** Request to publish `mushiki` (blocked as similar to `shiki`)

Hi npm support,

I'm trying to publish a new package called `mushiki` (a Bun web framework), but the registry rejects it with:

```
403 Forbidden - PUT https://registry.npmjs.org/mushiki
Package name too similar to existing package shiki;
try renaming your package to '@sys9kdr/mushiki' and publishing with 'npm publish --access=public' instead
```

`shiki` is a syntax highlighter and has nothing to do with this project. The repo is https://github.com/sys9kdr/mushiki and my npm username is `[your npm username]`. I've been using the name Mushiki throughout the project and would rather not change it, since `mushiki` is what the docs and imports use.

Could someone take a look and let me know if the name can be approved manually? Happy to provide any more details if needed.

Thanks,
`[your name]`
