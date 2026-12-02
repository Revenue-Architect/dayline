# Contributing

Thanks for helping. Issues and pull requests are welcome.

- **Sign off your commits** under the [Developer Certificate of Origin](https://developercertificate.org/): `git commit -s`. It says you wrote the change or have the right to submit it under Apache-2.0. There is no CLA.
- **Before a pull request:** `pnpm check` and `pnpm test` pass. UI changes also pass `pnpm test:ui`.
- **Bigger changes:** open an issue first. Decisions are recorded in `docs/03-adr-log.md`; a change of direction adds an ADR.
- **UI:** reusable components live in `@dayline/ui` (`packages/ui`); read `docs/08-ui-system.md` first.
