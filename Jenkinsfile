// ShipPulse — Jenkins declarative pipeline (DevOps Lab 7, Achindra Sharma 2547105)
//
//   Checkout -> Quality gates (4 in parallel) -> Build image -> Smoke test -> Push
//            -> Deploy staging (rollout gate + version gate + auto-rollback)
//            -> Manual approval -> Deploy production (same gates)
//
// Job parameters (BRANCH, BREAK_DEPLOY) are defined as code in jenkins/casc/jenkins.yaml.
// Every step calls an npm script or a script in scripts/ that GitHub Actions also uses,
// so both CI systems run the same checks.

pipeline {
  agent any

  options {
    timestamps()
    disableConcurrentBuilds()                 // two deploys to one cluster must not interleave
    buildDiscarder(logRotator(numToKeepStr: '30'))
    timeout(time: 45, unit: 'MINUTES')
  }

  environment {
    REGISTRY      = 'localhost:5001'          // kind-registry, reachable from the Docker host and the nodes
    STAGING_URL   = 'http://shippulse-control-plane:30081'
    PRODUCTION_URL = 'http://shippulse-control-plane:30082'
    SMOKE_NETWORK = 'kind'                    // Jenkins runs in a container on the kind network
  }

  stages {
    stage('Checkout') {
      steps {
        script {
          env.GIT_SHA = sh(script: 'git rev-parse HEAD', returnStdout: true).trim()
          // Immutable tag: commit + build number. A re-run of the same commit gets a new tag instead of
          // silently overwriting the image that an older ReplicaSet (the rollback target) points to.
          env.IMAGE = "${env.REGISTRY}/shippulse:${env.GIT_SHA.take(12)}-b${env.BUILD_NUMBER}"
          currentBuild.displayName = "#${env.BUILD_NUMBER} ${params.BRANCH} ${env.GIT_SHA.take(7)}"
        }
        sh 'git log -1 --format="%h %an: %s"'
      }
    }

    stage('Quality gates') {
      parallel {
        stage('Unit tests')         { steps { sh 'npm test' } }
        stage('Lint JS')            { steps { sh 'npm run lint' } }
        stage('Lint Dockerfile')    { steps { sh 'hadolint Dockerfile' } }
        stage('Validate manifests') { steps { sh 'npm run k8s:validate' } }
      }
    }

    stage('Build image') {
      steps {
        sh '''
          docker build \
            --build-arg GIT_SHA="$GIT_SHA" \
            --build-arg BUILD_NUMBER="$BUILD_NUMBER" \
            --build-arg BUILT_BY=jenkins \
            --build-arg BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
            -t "$IMAGE" .
        '''
      }
    }

    stage('Smoke test image') {
      steps { sh 'bash scripts/smoke.sh "$IMAGE" "$GIT_SHA"' }
    }

    stage('Push image') {
      steps { sh 'docker push "$IMAGE"' }
    }

    stage('Deploy staging') {
      environment {
        APP_URL = "${env.STAGING_URL}"
        FAIL_READINESS = "${params.BREAK_DEPLOY ? '1' : '0'}"   // simulate a release that never gets Ready
      }
      steps { sh 'bash scripts/deploy.sh staging' }
    }

    stage('Approve production') {
      when { expression { params.BRANCH == 'main' } }
      steps {
        timeout(time: 30, unit: 'MINUTES') {
          input id: 'Promote', message: "Promote ${env.GIT_SHA.take(7)} to production?", ok: 'Deploy to production'
        }
      }
    }

    stage('Deploy production') {
      when { expression { params.BRANCH == 'main' } }
      environment { APP_URL = "${env.PRODUCTION_URL}" }
      steps { sh 'bash scripts/deploy.sh production' }
    }
  }

  post {
    success { echo "Delivered ${env.IMAGE}" }
    failure { echo "Pipeline failed — nothing after the failed stage ran; deployed environments keep their previous release." }
    always  { sh 'docker image prune -f --filter "until=24h" >/dev/null || true' }
  }
}
