pipeline {
    agent { label 'cff-linux' }
    options {
        skipDefaultCheckout(true)
        disableConcurrentBuilds()
        buildDiscarder(logRotator(numToKeepStr: '20'))
        timeout(time: 25, unit: 'MINUTES')
    }
    parameters {
        string(name: 'RELEASE_TAG', defaultValue: '', trim: true, description: 'Optional Git tag, such as v23. Leave blank to build the checked-out commit.')
        choice(name: 'DEPLOY_TARGET', choices: ['none', 'lab', 'production'], description: 'Lab uses separate data on port 38428. Production uses the existing CFF on port 38427.')
        string(name: 'UNRAID_HOST', defaultValue: '192.168.50.19', trim: true, description: 'Unraid address, used only when deploying.')
    }
    stages {
        stage('Checkout') {
            steps {
                deleteDir()
                checkout scm
                script {
                    env.CFF_IMAGE = sh(returnStdout: true, script: '''#!/usr/bin/env bash
set -euo pipefail
commit=$(git rev-parse HEAD)
release_tag=${RELEASE_TAG:-}
if [[ -n "$release_tag" ]]; then
  [[ "$release_tag" =~ ^v[0-9]+([.][0-9]+){0,2}$ ]] || { echo 'Enter a release tag like v23 or v23.1.' >&2; exit 2; }
  commit=$(git rev-parse --verify "refs/tags/$release_tag^{commit}") || { echo 'Tag unavailable. Make sure you pushed it and Jenkins fetches tags in its Git checkout.' >&2; exit 2; }
fi
mkdir -p .jenkins-out
source_dir=$(mktemp -d "$PWD/.jenkins-out/source.XXXXXXXX")
git archive "$commit" | tar -xf - -C "$source_dir"
printf '%s\n' "$source_dir" > .jenkins-out/source-dir
image="cff:git-${commit:0:12}"
printf 'commit=%s\nimage=%s\n' "$commit" "$image" > .jenkins-out/release.txt
printf '%s\n' "$image"
''').trim()
                    currentBuild.description = "${env.CFF_IMAGE} · ${params.DEPLOY_TARGET ?: 'none'}"
                }
            }
        }
        stage('Build image') {
            steps {
                sh '''#!/usr/bin/env bash
set -euo pipefail
docker build --tag "$CFF_IMAGE" --label "org.opencontainers.image.revision=$(sed -n 's/^commit=//p' .jenkins-out/release.txt)" "$(cat .jenkins-out/source-dir)"
'''
            }
        }
        stage('Test and smoke check') {
            steps {
                sh '''#!/usr/bin/env bash
set -euo pipefail
bash ci/test-image.sh "$CFF_IMAGE" "$(cat .jenkins-out/source-dir)" | tee .jenkins-out/test.log
'''
            }
        }
        stage('Deploy to Unraid') {
            when { expression { params.DEPLOY_TARGET in ['lab', 'production'] } }
            steps {
                withCredentials([file(credentialsId: 'cff-unraid-known-hosts', variable: 'CFF_KNOWN_HOSTS')]) {
                    sshagent(credentials: ['cff-unraid-ssh']) {
                        sh '''#!/usr/bin/env bash
set -euo pipefail
[[ "$UNRAID_HOST" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || { echo 'Enter a host name or IPv4 address.' >&2; exit 2; }
case "$DEPLOY_TARGET" in lab|production) ;; *) exit 2 ;; esac
ssh_options=(-o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$CFF_KNOWN_HOSTS")
target="root@$UNRAID_HOST"
docker save "$CFF_IMAGE" | ssh "${ssh_options[@]}" "$target" docker load
ssh "${ssh_options[@]}" "$target" "bash -s -- '$DEPLOY_TARGET' '$CFF_IMAGE'" < ci/deploy-unraid.sh
'''
                    }
                }
            }
        }
    }
    post {
        always {
            archiveArtifacts artifacts: '.jenkins-out/release.txt,.jenkins-out/test.log', allowEmptyArchive: true
            sh '''#!/usr/bin/env bash
set -eu
if [ -f .jenkins-out/source-dir ]; then
  source_dir=$(cat .jenkins-out/source-dir)
  case "$source_dir" in "$PWD"/.jenkins-out/source.*) rm -rf -- "$source_dir" ;; esac
fi
rm -f .jenkins-out/source-dir .jenkins-out/release.txt .jenkins-out/test.log
'''
        }
    }
}
