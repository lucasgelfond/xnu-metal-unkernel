# Pending kwemu patches

Patches that are written but not measured. `scripts/setup.sh` applies only `patches/kwemu/*.patch`, so a fresh build skips this folder.

- `0029-profile-counters.patch`: TLB/flush counters for the `-Dkwemu-stats` build only (work/profile/build-stats.sh, docs/profile-2026-12-04.md), rebased onto `0001..0028`.

Note: `0026-validation-epoch.patch` and `0027-validation-epoch-tests.patch` have been promoted to `patches/kwemu/` along with `0028-block-validation-epoch.patch`.

A patch moves up into `patches/kwemu/` when its branch is merged after measurement.
