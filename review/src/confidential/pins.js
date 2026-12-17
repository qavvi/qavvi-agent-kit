import { deepseekId, getGpuModel, gpuId } from "../../shared/gpu-models.js";

// Deployment allowlist, reviewed 2026-12-17 UTC from separately verified public
// Intel/NVIDIA evidence. This is trust on first verification. The hashes lock
// the observed deployments, not a claim of an independent code audit.
const gateway = {
  os: "4597735f1a38ad8ec9f781356b88737fc052062deb7c9aaa4be89bf1b35643ca",
  compose: "f8d01d5b5d8ba4b1f594a7bb92a9283f339435fd1da044860febaa9dc4a95e5d",
};
const workerOS =
  "3bb7d262416f47db06855d7b7cf7d380538747206014b3c0adcddfef9b7c4ef2";
const qwenDeployment =
  "e4b83d924284eece9b972d8e18bd88dac4dd529031b00311ef5044eaa60ba8d9";
const glmDeployment =
  "d7871cce53c04f1ceae14ec277e2c33b83d275ce0ee8158bac3362113d67f19b";
const qwen38Deployment =
  "32e60a8437f1b78d3e1624020dabe28282308e6bdcdc2b4f60da681357db10fc";
const qwen38OS =
  "91fd5d69ccee3e5ea4f2aeb8c9b632c4358c4ecfc29ba1aa6fb1e402af209829";

const deepseekDeployments = [
  "b18b8dbec2fa098184d765e756b9a6d3773e992694ac476dce3610ba4005121e",
  "e3902667a26282dd8b4015a901848c521b20243a155a457148f88acf48a45959",
  "edabf8039210336d90fe966dfc4e48216551dfd8b05d54e96d3f3f0e0da850d4",
];
// The same deployment also serves a research variant with a different key.
const deepseekKey =
  "236f5a6b91dd47dc3b7b36e43d4eb531a042ffb8f8fbf3a1555b78cef4fdda4c";

// Only accept deployments explicitly reviewed for the exact route.
const deployments = new Map([
  [deepseekId, deepseekDeployments],
  [gpuId, [qwenDeployment, glmDeployment]],
  ["Qwen/Qwen3.6-35B-A3B-FP8", [qwenDeployment]],
  ["Qwen/Qwen3-VL-30B-A3B-Instruct", [qwenDeployment]],
  ["Qwen/Qwen3.8-27B", [qwenDeployment, qwen38Deployment]],
]);
// Bind both GLM workers to the same reviewed key before encryption.
const glmKey =
  "5a0210f2442c79355784f9de021985429561da5bacc3a4424b01ac52b7e0caff";

// See tests/fixtures/near-dec16-actions.json. Each later GLM or Qwen state
// expires exactly one superseded event under the measured manager's rules.
const morningWorkers = new Map([
  [
    glmDeployment,
    new Map([
      [
        "d96c4dcc75d050108654bea9204b985a442e948aabd50d6aee0c9b496556f983",
        Date.parse("2026-12-16T07:35:00Z"),
      ],
      [
        "db267f9753de0cf288155faf3a368db98ccafb6f4402b66ee01d179505e2cd15",
        Date.parse("2026-12-23T05:17:40Z"),
      ],
      [
        "81325aaae6319834cca7913ee8178a9ab2848cb39c81f94731aa413441bd57b4",
        Date.parse("2026-12-23T05:22:13Z"),
      ],
      [
        "a1294f03c176d1e3583f53cee8bd44097fed695ab11123641958944ba9ce0db1",
        Date.parse("2026-12-23T06:02:57Z"),
      ],
      [
        "931d4d8c75691c1cf5c3d14db01970196bd39c3c28976f675e8eae62a08898d9",
        Date.parse("2026-12-23T06:02:58Z"),
      ],
      [
        "67dec715a6ffc3703ab0cbd75ee9c06acdc5c18cac078906c2bb7bffa5ae3c73",
        Date.parse("2026-12-23T06:03:46Z"),
      ],
      [
        "5d68d94339dba22f15f34c13ea363dd41da33a792a48a866781a0db796cf74f6",
        Date.parse("2026-12-23T07:35:00Z"),
      ],
    ]),
  ],
  [
    qwenDeployment,
    new Map([
      [
        "2a32dbac2c707575156e8e50859d71f963c9e3acea8665769efdea957a620fbc",
        Date.parse("2026-12-16T07:21:17Z"),
      ],
      [
        "8ef518f4a82f46569ccfc03b94efafe330cd949f13add55937b911a61fe205af",
        Date.parse("2026-12-22T17:31:52Z"),
      ],
      [
        "fb5183db274619d028d113a6c5c30b20a0df5cd3f91cd613a1e8478d0849b5eb",
        Date.parse("2026-12-23T06:22:12Z"),
      ],
      [
        "e0b3c5b26fa69b1b48b21b072e40a946c17b9b5e271f97816947b2694e68741d",
        Date.parse("2026-12-23T06:29:33Z"),
      ],
      [
        "3afbaf9052efea8b2654221187ec9d4d0d233dff2b156d59731681c7eca61b47",
        Date.parse("2026-12-23T06:31:21Z"),
      ],
      [
        "3c4ad098a7e8a7756f14c072956fa3734b8e27b00630727e1afbd81e40018b70",
        Date.parse("2026-12-23T06:40:31Z"),
      ],
      [
        "8f7be02318bd874934cd2cdb00be99b16b976214ef7f90588c3aaa55435d557c",
        Date.parse("2026-12-23T06:42:24Z"),
      ],
      [
        "2637bce459b1730c8ba294692bcfda1cdd93b3e3aa7d65dd2b046b908ab0da51",
        Date.parse("2026-12-23T06:44:06Z"),
      ],
      [
        "4ad35cca29ab2dcb35d96e15ff947ce59d5eb50f01754bc3cf5bbc39404f6a5c",
        Date.parse("2026-12-23T07:04:26Z"),
      ],
      [
        "58d2d1496bfbb156e0a5c2f43a64cadf98b7a6364ef7991c78f175a5b1d2bd70",
        Date.parse("2026-12-23T07:10:31Z"),
      ],
      [
        "945464476cab3f06aab48a06f63d4e0d37cfdcd35e83ffe9bb77cc363ad64b84",
        Date.parse("2026-12-23T07:21:17Z"),
      ],
    ]),
  ],
  [
    qwen38Deployment,
    new Map([
      [
        "93debb066dc1aac3cc48187a9cff25a31662cc0f8c58b2485b969c20b2aa340a",
        Date.parse("2026-12-16T02:07:01Z"),
      ],
      [
        "8e2fb7bcb2a856c09648cafe8f9822e0dec00af7d0b0c2e2e99a5dae4418d762",
        Date.parse("2026-12-19T18:49:57Z"),
      ],
      [
        "93855793ec8fb83969b0eeaf176a410137599dc2e63e44bfa190e884aa4386fc",
        Date.parse("2026-12-19T18:56:12Z"),
      ],
      [
        "5031c044ec8a09f088f87d86812c823b25f244d0621b07d45eed3c44880dea08",
        Date.parse("2026-12-19T18:56:23Z"),
      ],
      [
        "966e22505e172614c712634207eec6d242f5f4541359c207fabccf5adb62843a",
        Date.parse("2026-12-19T18:56:55Z"),
      ],
      [
        "d39b25096769210536ead6ad222e5f84ab29909d703177231ad92065306de119",
        Date.parse("2026-12-23T02:05:19Z"),
      ],
      [
        "faf31f155c10dd007a994c1deb519481ba03d51292989231458bee9e3675b219",
        Date.parse("2026-12-23T02:05:46Z"),
      ],
      [
        "34ee16f3435eb92f637c59e5dfa11d03b386a256d3cd2a2f1a30036311b442cb",
        Date.parse("2026-12-23T02:05:50Z"),
      ],
    ]),
  ],
]);

// December 16 at 22:00 UTC. The manager changed two logs. The Qwen 3.8
// worker did not change. Pin each exact log and each future seven-day
// expiration of a superseded action. Never normalize the log at runtime.
const beforeQwenRestart = new Map([
  [qwen38Deployment, morningWorkers.get(qwen38Deployment)],
  [qwenDeployment, new Map([
    ["62847e518b4282f3618da889416ecf395bbf5cd6f66c31803707b6d61a5ee2b5", Date.parse("2026-12-16T20:08:23Z")],
    ["69c2ea1f9854d9183744fe4f33c4b2b95fdd5dbf302d2bc3356c8f999e684db2", Date.parse("2026-12-22T17:31:52Z")],
    ["051d0dc1eb806ec20c4b2bf62d93f90d64e754de396d54f6cb7b1611a07ee8d6", Date.parse("2026-12-23T06:22:12Z")],
    ["9c0df9183b76932e44b1b80f975978fe56db65e26ea92cb0d214eea4a6aad9f5", Date.parse("2026-12-23T06:29:33Z")],
    ["48b3643caa21a52905e16e8be88e5377278dedd059e49ada79b93e5cd9f67e32", Date.parse("2026-12-23T06:31:21Z")],
    ["0dc98cff366632f19db49c30a859954f281751d85543a6c283bb6d6cecfbf8fd", Date.parse("2026-12-23T06:40:31Z")],
    ["ff5e7494f99ee5596a4557dd3008ef3ffb3f0928424804037f3bc4a27eaf322c", Date.parse("2026-12-23T06:42:24Z")],
    ["7342e6b3bcffa20538a994b1a654f50ec8a6742ab54f1c1c25c82e2e27163c66", Date.parse("2026-12-23T06:44:06Z")],
    ["0224210aa4a1e6e44e97b38d41b0c71af3a276b658492c40e0e98c33823c6662", Date.parse("2026-12-23T07:04:26Z")],
    ["02017d77828110bb39d4cf4fe0fd3de08498198efa3a95e7f7f1858655a34fca", Date.parse("2026-12-23T07:10:31Z")],
    ["ccb36dc6e178de1b3bca7357a022a838550bff34bbb92c5f1ce4d79b6f52a837", Date.parse("2026-12-23T07:18:02Z")],
    ["2760bd171cfabfecf6c740f68f7e6c4d8eb0c29cf90fce0729ea9e3792b524ac", Date.parse("2026-12-23T07:21:17Z")],
    ["1b1b676dc6931e15453391878c7ae2324102281b41f0ddadeff280b01fa6fad3", Date.parse("2026-12-23T20:08:07Z")],
  ])],
  [glmDeployment, new Map([
    ["a6b45d97b4c003b40a592d01dc992685ca7ea44b4ec0181aeb076e9e4c820be4", Date.parse("2026-12-16T19:43:42Z")],
    ["b9311bb17c31a6af5f3ee841e9c013aee096f3ede428297736271762f22fffc9", Date.parse("2026-12-23T05:17:40Z")],
    ["932e53b6fdc657bff0618c67637cb20a643087b3d0d14ad36c8ec74e490d0539", Date.parse("2026-12-23T05:22:13Z")],
    ["8741912ac682dc43639d6a30e2dfdb37f8c60b9865c6ab92e0e8d7cf81acbd12", Date.parse("2026-12-23T06:02:57Z")],
    ["0942741b7c0faa033a1e9bdb071a29f25c8906ce207b3a315a1744f2f30f94dc", Date.parse("2026-12-23T06:02:58Z")],
    ["5e9f4a44a78786de6aaa78dd4b547cc820d3105b0f0743eea5148c727ce91cb5", Date.parse("2026-12-23T06:03:46Z")],
    ["1a9eaa014249efef425a4d055917edc4fd91aa84891e00d086d905169cc64a59", Date.parse("2026-12-23T06:04:02Z")],
    ["0bb73371bb9713df33290c8f0a4b5ac7fd6bc596f041e540da8bdc01b5411b13", Date.parse("2026-12-23T07:35:00Z")],
    ["611e41fb06fd7265f94068457d0bc38e813a5c092a7101c7bb150807ac3a7df5", Date.parse("2026-12-23T19:38:09Z")],
    ["aa59a0e9639ffb868d75f552e3f999257bd010b74398f3aa2d4149532001ebe5", Date.parse("2026-12-23T19:42:19Z")],
    ["77d7bc976fb7e6331935e0a025e872f00512d122714cf2b7b96661d38fe22363", Date.parse("2026-12-23T19:42:25Z")],
  ])],
  [deepseekDeployments[0], new Map([
    ["9ab1b6fde3ea5f26ae2933086ff401d0cd3396ce22a285b18a1ebb2fbf2a4f5c", Date.parse("2026-12-16T04:55:36Z")],
    ["427882d04bb010f4c1e913b999c89dec4a6370cfd9e8b6727c6b0767b90dad8c", Date.parse("2026-12-17T22:47:46Z")],
    ["fa1b9e00fd9ec72fcf96c8737da86620a4ceea79f5726ca00a22213d2dab5d4a", Date.parse("2026-12-17T22:47:54Z")],
    ["5e146980651ebb06907db13d05685ef9a0e5c7eaf91c706bc08918df5c957bfe", Date.parse("2026-12-17T22:49:03Z")],
    ["72e1c227e57455c85135a3c71d906deb8ca113f3d455b89c7aea4cee39fd27e2", Date.parse("2026-12-23T04:41:19Z")],
    ["2199a22e8e5a2c3d4403e19da6e9b5f49a6b82bb07c187e1463c215c2cd01be7", Date.parse("2026-12-23T04:45:23Z")],
  ])],
  [deepseekDeployments[1], new Map([
    ["721ec9c26acb7f7e7ce4753cf98b5f1da363e2a863d0d7d033fe147d8067cae3", Date.parse("2026-12-16T04:28:28Z")],
    ["1f344d7f5a8c4977b993e06f30ee4eb631d96d6fa21fae296438796be4268df0", Date.parse("2026-12-17T22:13:35Z")],
    ["c09c6437e7d41927b5280c47f5beec98a2cc11ab23d45c962efcaf02c71bb2e8", Date.parse("2026-12-17T22:13:44Z")],
    ["0a1cf23f035faac486bfc068dad52ab7e7188bb40e7b95c32ea092b3a557bc4c", Date.parse("2026-12-17T22:15:00Z")],
    ["ab960f98e705395edcf931b45980277cadb353a743483bad0e2451c941960cc5", Date.parse("2026-12-23T04:11:25Z")],
    ["8944f54c176fb66045772ebad4aa3e288ce2987626120536ad97d35dc30657b2", Date.parse("2026-12-23T04:14:45Z")],
  ])],
  [deepseekDeployments[2], new Map([
    ["7a412ba0dd01d5316d64c8dea71dc22f2ebf538b56d86b5ecea2fef8d83dbffb", Date.parse("2026-12-16T03:32:48Z")],
    ["b0c70bc672d968c99a158865e6ffeacbdd08887abddb8124b4ea36b0ab55f2b5", Date.parse("2026-12-17T19:11:14Z")],
    ["294e9a38e72ce001257c16cd27b5703d75bddfdd7c3f025ae214773db557eeb4", Date.parse("2026-12-17T19:11:23Z")],
    ["43ce765483c9305b1da0f03f0866420e8be2e6bcbacc78ab07f461954b1c57a7", Date.parse("2026-12-17T19:12:39Z")],
    ["0f60339e1160b7303f44b1c8bcbc0040023d8ab05b1d6b6644a460ddab1240e8", Date.parse("2026-12-23T02:18:45Z")],
    ["aac3c6bb8f3fdcf01ad2762eedf31aaa27351f967e9c93019778f49ed2637611", Date.parse("2026-12-23T02:18:55Z")],
    ["95eefefbe158a307874cc880193c2be9d1851930b735003d79b4d1452c18410e", Date.parse("2026-12-23T02:23:58Z")],
    ["a65a238666c47ffb242a0f550a0af1195d5e8deed904bbdee36555819a9cc9d3", Date.parse("2026-12-23T02:37:22Z")],
    ["ce3fc2271465e52f126f841c0be1b97eb76e1a19741ac2e0aa00bac354b3594f", Date.parse("2026-12-23T03:26:34Z")],
    ["665518d5c458aebdfa4c3a741d40beacf04c1b7f9931e3ae3c852df5b1bd97ad", Date.parse("2026-12-23T03:32:48Z")],
  ])],
]);

// NEAR restarted Qwen3 VL on the shared worker at 22:12 UTC. Keep the
// earlier log for saved receipts only. The other workers did not change.
const beforeFluxRemoval = new Map([
  ...beforeQwenRestart,
  [qwenDeployment, new Map([
    ["7e78fb94e485787e456f1213c12ef99e090a5d7996032677e9a57a76294e8217", Date.parse("2026-12-16T22:12:23Z")],
    ["45d06805f98543656748a5f57c9523f78efe8a4b1506ad8a7258275a54eee585", Date.parse("2026-12-22T17:31:52Z")],
    ["705bc8ccde0782eaa87c9d3b2c86420a2464242d48601543a2df4fbe1f6fea70", Date.parse("2026-12-23T06:22:12Z")],
    ["a2db87db17515605f24e1a7fb55e472970ecaa4637c57ea16067161584a86cee", Date.parse("2026-12-23T06:29:33Z")],
    ["d2dd8046452c9d641308ecc9fa0529dc8649b0e8b1db589217af386fa11c504a", Date.parse("2026-12-23T06:31:21Z")],
    ["d6800dab642dbba89dd9e310f85d1f321bc66d85bb985fe01393a92815a5e159", Date.parse("2026-12-23T06:40:31Z")],
    ["2e1cd03cf7d2f05c0bfe43be2fea161efe1d6ea25730d0379865350f2a676368", Date.parse("2026-12-23T06:42:24Z")],
    ["2a48a7cfb60e5c40cd552a6223adfe9fb397e0c8efadb5334de3c558bc9265d5", Date.parse("2026-12-23T06:44:06Z")],
    ["b20de7f7faf68e28ba0a7e9ca9effc546eb457b65d52bd97fcf41009b47e716d", Date.parse("2026-12-23T07:04:26Z")],
    ["1a75cb917de266c2de244fbc5a1ce6885dc14bb71e98778e7a0367942f5a402e", Date.parse("2026-12-23T07:10:31Z")],
    ["cd8bc3a5cd5183c4a6cc2ee5e79ab5ef8d7bf89aaaad4d4ad9194dccb97e1131", Date.parse("2026-12-23T07:18:02Z")],
    ["fd4ff3a75f0fdd4077db84a8811a58a8db48c59e9843a6ab6e758aa7c09b4907", Date.parse("2026-12-23T07:21:17Z")],
    ["2de92310061c59f7609a9763cafed67cd6d216caa0941cc84e18d2aa103f4f67", Date.parse("2026-12-23T20:08:07Z")],
    ["f6c1ee681c318e227b398102a4c1def4bf76fc53e2ccb1868b51558911c46bf3", Date.parse("2026-12-23T20:08:23Z")],
    ["a192eee7ddb0555e8a96234456c5f1b0cf449f3194c6a518969fa7973a2aed4d", Date.parse("2026-12-23T22:09:42Z")],
  ])],
]);

// December 17. The shared worker removed FLUX. Only the final nginx
// startup and the exact seven-day expirations of events 6 to 22 are valid.
const workers = new Map([
  ...beforeFluxRemoval,
  [qwenDeployment, new Map([
    ["efeffc308f1caf05ba964803f940b1ed285f231843bdd6665d376ef10e9139da", Date.parse("2026-12-17T07:13:53Z")],
    ["f856c89539f31e4d476031de2cd712aa3a1351ed51be1a4a0b4ba18c3258a322", Date.parse("2026-12-22T17:31:52Z")],
    ["06c9c062298d54bdd2a6a2b4f6cb041c8bec5b23fba47f4a03a7a013b9a9b59f", Date.parse("2026-12-23T06:22:12Z")],
    ["96afee956e48f02369f92b04765461429e485c97be51ea1c648ce80cc1351321", Date.parse("2026-12-23T06:29:33Z")],
    ["bb38b28f277bb56bbdf78d5ad630ab2c10f6dc9fd0341854ff7367adaa9ce042", Date.parse("2026-12-23T06:31:21Z")],
    ["0f395875643eabfd4c5e67fcdd300a04f8ed6783b0b6110a934c599f63ebd8d4", Date.parse("2026-12-23T06:40:31Z")],
    ["987fef0a7f991f883a3d5c557b64540432a5af2826b1ddd57c757f814a61ef02", Date.parse("2026-12-23T06:42:24Z")],
    ["33390858abedf74ff0dc00cd6e2d77839f042a3fdcae49adac7e7edf474a89a9", Date.parse("2026-12-23T06:44:06Z")],
    ["9a330951ad83d48f167d5e0f7ae7322612073c437a8c9ecbd28845be9b3cef3a", Date.parse("2026-12-23T07:04:26Z")],
    ["2ebbf8326f22e7bdd5f148f6781d0304362c8f5529764c2a883346c51d741463", Date.parse("2026-12-23T07:10:31Z")],
    ["2cbf17572b25070cf7c008523b1a0cd007d609b08a30715f1b259726933889b2", Date.parse("2026-12-23T07:18:02Z")],
    ["6396cee1ac72af91eec528e65f6eb15f471c628dbdaf0b933e4fca237ac125d1", Date.parse("2026-12-23T07:21:17Z")],
    ["af7f72810cc5a89f834d642c729b016b7e6b150ce63462c03ec3ccaa35981957", Date.parse("2026-12-23T20:08:07Z")],
    ["c528fbc5cbbbb2cb3e1fca6a9141f084c7e331995ae9f900c13d45e89a899d86", Date.parse("2026-12-23T20:08:23Z")],
    ["760f402f2b7f139d7ffc19a48c9f39b252ade65c86c3932e9190e0c4aeb59aed", Date.parse("2026-12-23T22:09:42Z")],
    ["44110a7dce546d2419b9c70ac90aa7bee4e5d6cd2c97604920914af641ebe1b4", Date.parse("2026-12-23T22:12:23Z")],
    ["9460ba58e9eacb3b895d22cc718bfa3f0a57a2ff9d527bd6f5dc6a17396d0452", Date.parse("2026-12-24T07:13:42Z")],
    ["bd73ddd80246962d91654517e7cc76dead429d0dae5e1204d0e4a8fae147b40c", Date.parse("2026-12-24T07:13:43Z")],
  ])],
]);

// Only the exact worker logs previously observed on December 16, before
// the shared restart. The second Qwen 3.8 worker remained unchanged.
const beforeRestart = new Map([
  [qwenDeployment, new Map([
    ["5ba2055f648f3952f84bb20cd11afc2a8dec47112db8da07044c7d605a1e1e50", Date.parse("2026-12-15T17:31:52Z")],
  ])],
  [glmDeployment, new Map([
    ["334ecb206312385459c02edf25c2931cbdc8fe28247565a6b71184dd965d473c", Date.parse("2026-12-16T06:04:02Z")],
  ])],
  [qwen38Deployment, new Map([
    ["93debb066dc1aac3cc48187a9cff25a31662cc0f8c58b2485b969c20b2aa340a", Date.parse("2026-12-16T02:07:01Z")],
  ])],
]);

// Offline exports may include the previous measured deployments. They
// never authorize a new request or a verification of the current route.
const archivedWorkers = new Map([
  [
    qwenDeployment,
    // Exact, ordered logs only. NEAR prunes superseded actions after seven
    // days. The last two hashes cover only the scheduled expiry of the
    // earlier Sage startup and staging event. Never strip actions at runtime.
    new Map([
      ["f5ca1cd5fc973583a22bec4afb39f79d7d6a25dde5955b8df295c13f4008c577", 0],
      [
        "f3b69a7ea1b31fa645b0aa5bb3a4082f1fc9175ace43ba9ca7146de253aead4a",
        Date.parse("2026-12-15T18:40:54Z"),
      ],
      [
        "d4d3e0caa72b974a37d19779e9c0c0291024d3a70ec07246de7c13d5290e31ad",
        Date.parse("2026-12-16T03:10:40Z"),
      ],
    ]),
  ],
  [
    glmDeployment,
    new Map([
      ["4af2129aa12dfe08881df5f9f4ddf13d7932261ba33782f87b2b2d247a0ef49e", 0],
    ]),
  ],
  [
    qwen38Deployment,
    // Reviewed 2026-12-15. See tests/fixtures/qwen38-actions.json and
    // docs/gpu-receipts.md for the exact log and scheduled expirations.
    new Map([
      ["1dd4e7ed9b4e3e25b7e8f30ae239bee50ad36f47ecc9f83f461d846c35f44fe1", 0],
      [
        "eaaacfc43932f2a61ca4ceb1a9992a712ff6360e9e2f4f44fbf1ba7236df7328",
        Date.parse("2026-12-15T22:40:38Z"),
      ],
      [
        "b8a04d3f87372d0fd4f04c08df27be21188e0c822f16d393ccf8e4ba33a84c2b",
        Date.parse("2026-12-15T23:22:29Z"),
      ],
      [
        "f399e4701d685eb836e8630ad82cbfc483d7a151d44a57e507224be6b33f1a41",
        Date.parse("2026-12-19T18:49:57Z"),
      ],
      [
        "07e0fabbf7d49c1bda01e45d260d90a2d3f28ca1e704ce800699e05146172056",
        Date.parse("2026-12-19T18:56:12Z"),
      ],
      [
        "a0d8392471f29cfaaee1dcad020cf0fdd9154811275d0d8c2ffbd77f7827704a",
        Date.parse("2026-12-19T18:56:23Z"),
      ],
    ]),
  ],
]);

export class EvidenceUnavailableError extends Error {
  constructor() {
    super("The hardware report is unavailable. No prompt was sent. Try again or choose another confidential model.");
  }
}

export class DeploymentChangedError extends Error {
  constructor() {
    super("NEAR AI’s deployment does not match the approved version. No prompt was sent.");
  }
}

// NVIDIA's signed token can briefly precede its own valid-from time on
// this device. Request one fresh verdict for the same public evidence in
// the next second. The SDK still enforces every signature, time and nonce.
// This callback never retries an inference, a charge or a failed pin check.
/**
 * @param {import("@nearai/inference-sdk").GpuEvidenceVerifier} verify
 * @param {AbortSignal} [signal]
 */
export function verifyGpuEvidence(verify, signal) {
  return async (payload) => {
    signal?.throwIfAborted();
    try {
      await verify(payload);
    } catch (error) {
      if (
        error?.failure?.code !== "gpu.jwt_verification_failed" ||
        error.failure.details?.reason !== "not_yet_valid"
      ) throw error;
      signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 1100 - Date.now() % 1000));
      signal?.throwIfAborted();
      await verify(payload);
    }
  };
}

// All reports for a route must share its key. Reject incomplete
// evidence even if one individual report would pass all checks by itself.
export function checkWorkerSet(models, id = gpuId) {
  const policy = getGpuModel(id);
  const expected = new Set(deployments.get(id));
  if (!policy || policy.workerCount !== expected.size)
    throw Error("Unknown worker set.");
  if (id === deepseekId && models[0]?.signingPublicKey !== deepseekKey)
    throw new DeploymentChangedError();
  if (id === gpuId && models[0]?.signingPublicKey !== glmKey)
    throw new DeploymentChangedError();
  requireWorkers(models, expected);
}

function requireWorkers(models, expected) {
  const key = models[0]?.signingPublicKey;
  if (
    !key ||
    models.length !== expected.size ||
    !models.every(
      (m) =>
        m.signingPublicKey === key &&
        expected.delete(m.deployment.runtimeMeasurements.composeHash),
    )
  ) {
    throw new DeploymentChangedError();
  }
}

// Imported reports select one generation of measurements for the
// entire receipt. The SDK validates the quoted action digest and we
// recompute it from the full log before any report can be trusted.
const receiptPolicies = new Map([
  ["current", workers],
  ["before-flux-removal", beforeFluxRemoval],
  ["before-qwen-restart", beforeQwenRestart],
  ["morning", morningWorkers],
  ["before-restart", beforeRestart],
  ["legacy", archivedWorkers],
]);

export function receiptGeneration(attestations) {
  const hashes = attestations.map((report) =>
    report.composeManagerAttestation.actionsHash.replace(/^0x/i, "").toLowerCase(),
  );
  for (const [generation, policy] of receiptPolicies) {
    const logs = Array.from(policy.values());
    if (hashes.length && hashes.every((hash) => logs.some((set) => set.has(hash))))
      return generation;
  }
  throw new DeploymentChangedError();
}

export function checkReceiptWorkerSet(models, id, generation) {
  if (generation === "legacy" && id === gpuId)
    return requireWorkers(models, new Set(deployments.get(id)));
  checkWorkerSet(models, id);
}

// Match NEAR's quoted actions_hash encoding. Object field order can vary in
// transit. The chronological order of deployment actions remains significant.
export function encodeActions(actions) {
  return (
    "[" +
    actions
      .map((action) => {
        const keys = Object.keys(action);
        if (keys.some((k) => !/^[a-zA-Z0-9_]+$/.test(k)))
          throw Error("Unknown action field.");
        return (
          "{" +
          keys
            .sort()
            .map((k) => JSON.stringify(k) + ":" + JSON.stringify(action[k]))
            .join(",") +
          "}"
        );
      })
      .join(",") +
    "]"
  );
}

// The SDK validates quote freshness, key binding and log integrity. Pin the
// measured launcher AND deployment actions as those can change independently.
export async function checkPins(d, kind, id = gpuId) {
  const { osImageHash, composeHash } = d.runtimeMeasurements;
  if (
    kind === "gateway" &&
    !d.composeManager &&
    osImageHash === gateway.os &&
    composeHash === gateway.compose
  )
    return;
  if (kind === "model")
    return checkModelPins(d, deployments.get(id), workers);
  throw new DeploymentChangedError();
}

export async function checkReceiptPins(d, id, generation) {
  const policy = receiptPolicies.get(generation);
  if (!policy) throw new DeploymentChangedError();
  return checkModelPins(d, deployments.get(id), policy);
}

async function checkModelPins(d, allowed, pins) {
  const { osImageHash, composeHash } = d.runtimeMeasurements;
  const manager = d.composeManager;
  const os = composeHash === qwen38Deployment ? qwen38OS : workerOS;
  if (
    osImageHash === os &&
    allowed?.includes(composeHash) &&
    manager?.tcbStatus === "UpToDate" &&
    manager.runtimeMeasurements?.osImageHash === os &&
    manager.runtimeMeasurements?.composeHash === composeHash &&
    Array.isArray(manager.actions)
  ) {
    const bytes = new TextEncoder().encode(encodeActions(manager.actions));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hex = Array.from(digest, (v) => v.toString(16).padStart(2, "0")).join(
      "",
    );
    const validFrom = pins.get(composeHash)?.get(hex);
    if (validFrom !== undefined && Date.now() >= validFrom) return;
  }
  throw new DeploymentChangedError();
}
