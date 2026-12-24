# Profiles and image updates

See the [results](../../profile-updates.md). All sites, logins and files are
synthetic.

## A login in several versions of Chrome

[The probe](probe.mjs) signs in with the first Chrome and opens copies of that
profile in all three. It fails if anything other than the recorded data is
missing. After a kill it only prints what is missing, because that changes from
run to run. Use an unprivileged user on Linux amd64, OpenSSL, the repository's
Node version and three unpacked releases of Chrome. Pass the path of each
`chrome` executable.

```sh
node docs/research/fixtures/profile-update/probe.mjs "$old" "$current" "$next"
```

## A directory between two images

[The trial](move.mjs) needs Docker, a local Linux image with Bash, tar and
setpriv, and the repository's installed packages. One local image has two names,
because only the runtime tells images apart. The numbers are sizes in MiB. The
last two steps copy a file that the reader may not open and stop the old
Container halfway. Both must be reported.

```sh
docker pull debian:trixie-slim
node docs/research/fixtures/profile-update/move.mjs debian:trixie-slim 64 512
```
