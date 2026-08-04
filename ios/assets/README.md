# iOS assets

Place `masterList.pem` here to bundle CSCA trust anchors with the app. See
`scripts/build-master-list.md`. Without it, reads still work but
`verification.passportCorrectlySigned` is always false, with the reason
reported in `verification.errors`.
