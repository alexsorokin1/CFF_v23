# Practice CI/CD with CFF

The starter ZIP contains CFF v23 and a Jenkins pipeline. Keep each release as a Git tag. Jenkins can rebuild the tag you pick, run its tests, start its image for a smoke check, and optionally deploy that image to Unraid.

## 1. Put v23 in Git

Extract the ZIP to a clean folder on your PC. Use the folder that directly contains `Jenkinsfile` and `Dockerfile` as the repository root. Leave your live Unraid `data` folder and `.gemini.env` on Unraid. Create an empty private Git repository, then run these commands from the extracted `cff` folder:

```sh
git init -b main
git add .
git commit -m "Start CFF at v23 with Jenkins CI"
git tag -a v23 -m "CFF v23"
git remote add origin YOUR_PRIVATE_GIT_REPO_URL
git push -u origin main
git push origin v23
```

If you kept an earlier source ZIP or Git commit, you can preserve it under its real version tag using the same repository layout. An image still on Unraid can be kept for rollback, but it is not a replacement for the original source and tests. You can start the exercise with v23 even if older releases are missing.

## 2. Configure Jenkins and run CI

1. Connect a Linux Jenkins agent and label it `cff-linux`. On that agent Jenkins needs Git, Bash, Docker CLI with access to a working Docker daemon, and permission to pull the Node base image. An agent on another machine works as long as its image architecture matches Unraid.
2. Create a **Pipeline** job. Under **Pipeline script from SCM**, select **Git**, your repo URL and appropriate Git checkout credentials, branch `*/main`, script path `Jenkinsfile`. Use the Jenkins Pipeline and Git plugins. Keep tag fetching enabled and use a full checkout for the rollback exercises. Keep this job on a repository and branch whose contributors you trust.
3. Click **Build Now** for the initial run. Once Jenkins loads the parameters, use **Build with Parameters**. Put `v23` in `RELEASE_TAG`, or leave it blank to build the current commit. Leave `DEPLOY_TARGET=none` to run CI without connecting to Unraid.
4. Check the stages and the archived `.jenkins-out/release.txt` and `.jenkins-out/test.log` files. The image tag `cff:git-<short commit>` identifies the source revision. Tests and the smoke container use temporary data.

See the [Jenkins Pipeline guide](https://www.jenkins.io/doc/book/pipeline/) and [Declarative Pipeline syntax](https://www.jenkins.io/doc/book/pipeline/syntax/).

## 3. Deploy to a separate Unraid lab

1. Configure SSH on Unraid for your Jenkins agent. Add a Jenkins **SSH Username with private key** credential named `cff-unraid-ssh` for the Unraid `root` account. Install the **SSH Agent** and **Credentials Binding** plugins on Jenkins, and ensure the Linux agent has `ssh` and `ssh-agent`.
2. Verify the Unraid SSH host fingerprint through a trusted source. Save the corresponding known-hosts entry using the same host name or IP you will enter in Jenkins. Upload that file as a Jenkins **Secret file** credential named `cff-unraid-known-hosts`. The pipeline requires a matching host key. See the [SSH Agent plugin instructions](https://plugins.jenkins.io/ssh-agent/) and [Jenkins credential binding](https://www.jenkins.io/doc/pipeline/steps/credentials-binding/).
3. Run **Build with Parameters**, set `UNRAID_HOST` to your Unraid address, and choose `DEPLOY_TARGET=lab`. Jenkins sends the tested image over SSH. The lab runs as `cff-lab` at `http://YOUR-UNRAID-IP:38428` and saves data in `/mnt/user/appdata/cff-lab/data`. It starts with separate accounts and without production Gmail or Gemini credentials.

The deploy script performs a health check on Unraid. If the replacement fails, it attempts to restore and start the previous container. `production` uses the existing `cff` container on port 38427 and reuses `/mnt/user/appdata/cff/data` and its `.gemini.env` if present. Choose it only when you're ready to update the live app. Container rollback does not roll back changes to app data, so keep a backup before deploying or rolling back production.

## 4. Practice a full release

1. Make a small visible change, such as changing a dashboard heading, on a feature branch. Push it and merge it to `main` when ready.
2. Tag the merged commit and push the tag:

   ```sh
   git switch main
   git pull --ff-only
   git tag -a v23.1 -m "CFF v23.1 dashboard update"
   git push origin v23.1
   ```

3. In Jenkins, build `RELEASE_TAG=v23.1` with `DEPLOY_TARGET=lab`. Open port 38428 and see the change.
4. Practice rolling back by deploying `v23` to `lab`. Open the app and verify that the old heading is back. Your lab accounts and spending remain on disk. Use releases with compatible data when practicing rollbacks.

For a test-gate exercise, deliberately break a test on a practice branch and build with `DEPLOY_TARGET=none`. Fix it and build again. Keep deployment credentials out of jobs for untrusted changes.
