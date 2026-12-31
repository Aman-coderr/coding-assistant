import "dotenv/config";
import { defaultBuildLogger, Template } from "e2b";
import { describeBuildError } from "../src/api/buildDiagnostics.js";

const installMongoDB = `
set -eu
. /etc/os-release
case "$ID:$VERSION_CODENAME" in
  debian:bookworm) component=main ;;
  ubuntu:noble|ubuntu:jammy|ubuntu:focal) component=multiverse ;;
  *) echo "MongoDB 8.0 repository unavailable for $ID:$VERSION_CODENAME" >&2; exit 1 ;;
esac
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gnupg
curl -fsSL https://pgp.mongodb.com/server-8.0.asc -o /tmp/devforge-mongodb.asc
gpg --batch --yes --dearmor -o /usr/share/keyrings/mongodb-server-8.0.gpg /tmp/devforge-mongodb.asc
echo "deb [signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg] https://repo.mongodb.org/apt/$ID $VERSION_CODENAME/mongodb-org/8.0 $component" > /etc/apt/sources.list.d/devforge-mongodb.list
apt-get update
apt-get install -y --no-install-recommends mongodb-org-server mongodb-mongosh
rm -f /tmp/devforge-mongodb.asc
`;

const template = Template()
  .fromTemplate("base")
  .runCmd(installMongoDB, { user: "root" })
  .setStartCmd(
    "umask 077 && mkdir -p /tmp/devforge-mongodb && exec mongod --dbpath /tmp/devforge-mongodb --bind_ip 127.0.0.1 --port 27017 --nounixsocket",
    "mongosh 'mongodb://127.0.0.1:27017/appdb?serverSelectionTimeoutMS=1000' --quiet --eval 'quit(db.runCommand({ping: 1}).ok ? 0 : 1)'",
  );

if (process.argv[2] === "--dry-run") {
  console.log(await Template.toJSON(template));
} else {
  try {
    const build = await Template.build(template, "devforge-mongodb", { onBuildLogs: defaultBuildLogger() });
    console.log(`Set E2B_TEMPLATE=${build.templateId} on Render.`);
  } catch (error) {
    console.error(JSON.stringify(describeBuildError(error)));
    process.exitCode = 1;
  }
}
