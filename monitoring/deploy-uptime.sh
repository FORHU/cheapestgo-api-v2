#!/usr/bin/env bash
# Run from a checkout with the AWS profile used for infrastructure deployments.
set -euo pipefail

environment=${1:?usage: bash monitoring/deploy-uptime.sh staging|production}
case "$environment" in staging|production) ;; *) echo 'Expected staging or production' >&2; exit 2 ;; esac
region=${AWS_REGION:-ap-southeast-1}
bucket=${ARTIFACT_BUCKET:-forhu-deploy-artifacts}
stack="cheapestgo-uptime-$environment"
dir=$(cd "$(dirname "$0")" && pwd)
template=$(mktemp)
trap 'rm -f "$template"' EXIT
repo=FORHU/cheapestgo-api-v2
recipient=${UPTIME_ALERT_EMAIL:-$(gh variable get UPTIME_ALERT_EMAIL --repo "$repo")}
sender=${UPTIME_ALERT_FROM:-$(gh variable get UPTIME_ALERT_FROM --repo "$repo")}

# The default-branch GitHub workflow must recognize the ownership switch at cutover.
if [[ "$environment" == production ]]; then
  workflow=$(gh api "repos/$repo/contents/.github/workflows/uptime-probe.yml" -H 'Accept: application/vnd.github.raw+json')
  if ! grep -q 'vars.UPTIME_EMAIL_OWNER' <<<"$workflow"; then
    echo 'Release uptime-probe.yml to the default branch before switching production email.' >&2
    exit 1
  fi
fi

aws cloudformation package --region "$region" --template-file "$dir/uptime-stack.yml" \
  --s3-bucket "$bucket" --s3-prefix "monitoring/cheapestgo-uptime/$environment" --output-template-file "$template"

deploy() {
  aws cloudformation deploy --region "$region" --template-file "$template" --stack-name "$stack" \
    --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset \
    --tags "Project=CheapestGo" "Environment=$environment" \
    --parameter-overrides "Environment=$environment" "MailFrom=$sender" "MailTo=$recipient" "$@"
}
# A new monitor gathers observations with delivery disabled. An update preserves the existing setting.
deploy
for attempt in {1..30}; do
  state=$(aws cloudwatch describe-alarms --region "$region" --alarm-names "$stack-availability" \
    --query 'MetricAlarms[0].StateValue' --output text)
  [[ "$state" == OK ]] && break
  sleep 15
done
if [[ "$state" != OK ]]; then
  echo "Availability is $state. Check the probe logs and alarm history before handing over email." >&2
  exit 1
fi
deploy SendAlerts=true
if [[ "$environment" == production ]]; then
  gh variable set UPTIME_EMAIL_OWNER --repo "$repo" --body aws
fi
