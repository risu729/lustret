# TigrisFS test inputs

[Build and test instructions](../#s3-client-control) cover two releases.
The [local patch](no-100-continue.patch) includes context from
[TigrisFS v1.2.7](https://github.com/tigrisdata/tigrisfs/tree/ce75b69142660935855fc01e14db16c5acb002a5/core/cfg).
It changes the configuration, adds the opt-in `--no-100-continue` flag
and tests its default and explicit values. The context and changes follow
the [Apache License 2.0](LICENSE). Retain the [GeeseFS notice](LICENSE.geesefs)
and the following source notices.

## conf_s3.go

Copyright 2019 Databricks

Copyright 2021 Yandex LLC

Copyright 2024 Tigris Data, Inc.

## flags.go

Copyright 2015 - 2017 Ka-Hing Cheung

Copyright 2015 - 2017 Google Inc. All Rights Reserved.

Copyright 2021 Yandex LLC

Copyright 2024 Tigris Data, Inc.

## flags_test.go

The pinned file has no separate copyright header. The
[additional wire test](lustret_test.go) exercises v1.2.8 with the upstream
change applied. It is a standalone Lustret fixture under the
[project license](../../../../LICENSE).
