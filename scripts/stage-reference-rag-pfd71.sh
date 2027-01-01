#!/usr/bin/env bash
# Stage a successful pfd77 build on pfd71. Never write to the live directory.
set -euo pipefail
cd "$(dirname "$0")/.."
job=${1:?expected pfd77 build ID}
[[ $job =~ ^rb-[0-9]{8}-[0-9]{6}-[a-f0-9]{8}$ ]] || exit 2
node --env-file=env/.env.prodfordev.77.agent --input-type=module - "$job" <<'JS'
import {execFileSync} from 'node:child_process'
const id=process.argv[2]
const j=JSON.parse(execFileSync('plugins/remote-build/lwt-rb',['status',id]))
if(j.jobId!==id||j.projectId!=='reference-rag'||j.state!=='Succeeded'||j.hostName!=='ProdForDev 77 Container SDK') throw Error('Unexpected source build')
console.log(id,j.sourceDigest)
JS
umask 077
d=$(mktemp -d)
trap 'rm -f "$d/ask" "$d/key"; rmdir "$d"' EXIT
printf '%s\n' '#!/bin/sh' 'node --env-file=env/.env.prodfordev.77 -p process.env.DEPLOY_SSH_PASSWORD' > "$d/ask"
chmod 700 "$d/ask"
node --env-file=env/.env.prodfordev.71 -p process.env.DEPLOY_SSH_KEY > "$d/key"
opts=(-o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ForwardAgent=no)
source77(){
  SSH_ASKPASS_REQUIRE=force SSH_ASKPASS="$d/ask" ssh "${opts[@]}" -o NumberOfPasswordPrompts=1 -p 2256 lwt@10.126.1.77 "docker exec linuxwebtool-prodfordev bash -e -o pipefail -c '$1'"
}
target71(){
  ssh "${opts[@]}" -o BatchMode=yes -i "$d/key" -p 45612 root@10.126.1.71 "docker exec -i linuxwebtool-prodfordev bash -e -o pipefail -c '$1'"
}
src=/app/data/plugins_data/volumes/remote-build/workspace/reference-rag/jobs/$job/out/reference-rag-remote
root=/app/data/plugins_data/volumes/reference-rag/versions
stage=$root/stage-$job
digest='find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-64'
expected=$(source77 "cd $src; test -x ReferenceRAG.WebHost; test -f ReferenceRAG.Infrastructure.dll; test -z \"\$(find . ! -type d ! -type f -print -quit)\"; test ! -e data; test ! -e logs; $digest")
[[ $expected =~ ^[0-9a-f]{64}$ ]] || exit 3
echo "SHA256 manifest $expected"
# Publish only a fully verified stage. Re-running an existing job only verifies it.
if target71 "test ! -e $stage" </dev/null; then
  incoming=$stage.partial-$$
  source77 "cd $src; tar -czf - ." | target71 "umask 077; mkdir $incoming; cd $incoming; tar -xzf -; test \"\$($digest)\" = $expected; mv -Tn $incoming $stage"
fi
target71 "cd $stage; test -x ReferenceRAG.WebHost; test \"\$($digest)\" = $expected; echo Verified:$stage; find . -type f -exec sha256sum {} + | (cd $root/current; sha256sum --quiet -c -) && echo Live-identical || { echo Live-differs; exit 4; }"
