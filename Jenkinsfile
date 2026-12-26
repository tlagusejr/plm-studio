pipeline {
    agent { label 'plm-build' }
    options {
        skipDefaultCheckout()
        disableConcurrentBuilds()
        disableRestartFromStage()
        buildDiscarder(logRotator(numToKeepStr: '20', artifactNumToKeepStr: '5'))
        timeout(time: 90, unit: 'MINUTES')
    }
    parameters {
        string(name: 'RELEASE_SHA', defaultValue: '', description: '현재 main의 40자리 소문자 커밋 SHA')
    }
    stages {
        stage('Manual main checkout') {
            steps {
                script {
                    if (currentBuild.getBuildCauses().size() != 1 ||
                        currentBuild.getBuildCauses('hudson.model.Cause$UserIdCause').size() != 1 ||
                        !(params.RELEASE_SHA ==~ /[0-9a-f]{40}/)) {
                        error('Start manually with the full main SHA')
                    }
                }
                deleteDir()
                git branch: 'main', changelog: false, poll: false,
                    url: 'https://github.com/tlagusejr/plm-studio.git'
            }
        }
        stage('Verify, build and package') {
            steps {
                sh 'python3.13 -I ops/jenkins/release.py build "$RELEASE_SHA" "$BUILD_NUMBER"'
            }
        }
        stage('Archive') {
            steps {
                archiveArtifacts artifacts: 'release.zip', onlyIfSuccessful: true
                sh 'python3.13 -I ops/jenkins/release.py confirm "$RELEASE_SHA" "$BUILD_NUMBER"'
            }
        }
    }
    post {
        always { deleteDir() }
    }
}
