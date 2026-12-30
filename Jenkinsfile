#!groovy

properties([
    disableConcurrentBuilds(),
    buildDiscarder(logRotator(artifactDaysToKeepStr: '',
                              artifactNumToKeepStr: '',
                              daysToKeepStr: '',
                              numToKeepStr: '100')),
    parameters([string(name: 'SLACK_CHANNEL', defaultValue: '#shiny-server', description: 'Slack channel to publish build message.')])
])

def prepareWorkspace(){ // accessory to clean workspace and checkout
  step([$class: 'WsCleanup'])
  checkout scm
  sh 'git reset --hard && git clean -ffdx' // lifted from rstudio/connect
}

def getBucketFromJobName(job) {
  def bucket = 'rstudio-shiny-server-os-build'
  if (job.contains('shiny-server-pro')) {
    bucket = 'rstudio-shiny-server-pro-build'
  }
  return bucket
}

def getPathFromBranch(branch_name) {
  def path = ''
  if (branch_name != 'master') {
    path = "branches/${branch_name.replaceAll('/','-')}"
  }
  return path
}

// Uploads a package that docker/jenkins/get-packages.sh got.
def s3_upload(os, arch, suffix, dailies) {

  // Derive path components from job name and branch
  def bucket = getBucketFromJobName(env.JOB_NAME)
  def path = getPathFromBranch(env.BRANCH_NAME)

  def file = sh(
    script: "basename \$(ls packaging/build/*-${suffix})",
    returnStdout: true
  ).trim()

  if (path.empty) {
    // If the path is empty, we're on master and don't want 'master' to appear
    // in the object paths.
    sh "aws s3 cp packaging/build/${file} s3://${bucket}/${os}/${arch}/"
    sh "aws s3 cp packaging/build/VERSION s3://${bucket}/${os}/${arch}/"

    // Publish the uploaded build to the dailies page (only for builds from
    // master)
    withCredentials([usernamePassword(credentialsId: 'posit-jenkins-rstudio', usernameVariable: 'GITHUB_USERNAME', passwordVariable: 'GITHUB_PAT')]) {
        sh "docker/jenkins/publish-build.sh --platform ${dailies} --url https://s3.amazonaws.com/${bucket}/${os}/${arch}/${file} --file packaging/build/${file}"
    }

  } else {
    // If the path is non-empty, we're on a branch other than master, and its
    // name should be included in the object paths.
    sh "aws s3 cp packaging/build/${file} s3://${bucket}/${path}/${os}/${arch}/"
    sh "aws s3 cp packaging/build/VERSION s3://${bucket}/${path}/${os}/${arch}/"
  }

}

try {
    timestamps {
        // The folders in S3, the end of the package's name, and the folder on the
        // dailies page, which has no level for the processor.
        def packages = [
          [os: 'ubuntu-20.04', arch: 'x86_64', suffix: 'amd64.deb', dailies: 'ubuntu-20.04'],
          [os: 'centos8', arch: 'x86_64', suffix: 'x86_64.rpm', dailies: 'centos8'],
          [os: 'ubuntu-20.04', arch: 'arm64', suffix: 'arm64.deb', dailies: 'ubuntu-20.04-arm64'],
          [os: 'centos8', arch: 'aarch64', suffix: 'aarch64.rpm', dailies: 'centos8-aarch64']
        ]
        node('docker') {
            stage('prepare ws') {
                prepareWorkspace()
            }
            // GitHub Actions builds the packages and tests them. Nothing is
            // uploaded unless all of its checks pass.
            stage('build and test on GitHub') {
                timeout(time: 60, unit: 'MINUTES') {
                    withCredentials([usernamePassword(credentialsId: 'posit-jenkins-rstudio', usernameVariable: 'GITHUB_USERNAME', passwordVariable: 'GITHUB_PAT')]) {
                        sh 'docker/jenkins/get-packages.sh'
                    }
                }
            }
            stage('s3 upload') {
                for (int i = 0; i < packages.size(); i++) {
                    s3_upload(packages[i].os, packages[i].arch, packages[i].suffix, packages[i].dailies)
                }
            }
        }

        if (env.BRANCH_NAME == 'master') {
          sendNotifications slack_channel: SLACK_CHANNEL
        }
    }

} catch(err) {
   sendNotifications slack_channel: SLACK_CHANNEL, result: 'FAILURE'
   error("failed: ${err}")
}
