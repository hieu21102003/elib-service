"""CLI entrypoint for `standardmd`."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from standardmd import DEFAULT_PIPELINE_VERSION
from standardmd.pipeline import run_pipeline_directory, run_pipeline_from_existing_job


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="standardmd",
        description="Trích xuất cục bộ T0-T5 cho PDF tiêu chuẩn kỹ thuật (không gọi mạng/API ngoài).",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    run_p = sub.add_parser("run", help="Quét thư mục PDF (chỉ đọc) và chạy pipeline T0-T5 ra work-dir ngoài repo.")
    run_p.add_argument("--input-dir", type=Path, required=True, help="Thư mục chứa file PDF đầu vào (chỉ đọc).")
    run_p.add_argument("--work-dir", type=Path, required=True, help="Thư mục làm việc NGOÀI repository.")
    run_p.add_argument("--pipeline-version", default=DEFAULT_PIPELINE_VERSION, help="Phiên bản pipeline.")
    run_p.add_argument("--from-stage", choices=["T0", "T1", "T2", "T3", "T4", "T5"], default=None)
    run_p.add_argument("--thresholds", type=Path, default=None, help="File JSON ghi đè ngưỡng G1-G7.")

    rerun_p = sub.add_parser("rerun", help="Chạy lại từ T3/T4/T5 trên job đã có mà không cần đọc lại PDF.")
    rerun_p.add_argument("--job-dir", type=Path, required=True)
    rerun_p.add_argument("--work-dir", type=Path, required=True)
    rerun_p.add_argument("--from-stage", choices=["T3", "T4", "T5"], default="T3")
    rerun_p.add_argument("--thresholds", type=Path, default=None)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "run":
        results = run_pipeline_directory(
            input_dir=args.input_dir,
            work_dir=args.work_dir,
            pipeline_version=args.pipeline_version,
            from_stage=args.from_stage,
            thresholds_path=args.thresholds,
        )
        summary = [
            {
                "source_filename": r["source_filename"],
                "file_sha256": r["file_sha256"],
                "decision": r["decision"],
                "job_dir": r["job_dir"],
            }
            for r in results
        ]
        print(json.dumps({"processed": len(summary), "jobs": summary}, ensure_ascii=False, indent=2))
        return 0

    if args.command == "rerun":
        res = run_pipeline_from_existing_job(
            job_dir=args.job_dir,
            work_dir=args.work_dir,
            from_stage=args.from_stage,
            thresholds_path=args.thresholds,
        )
        print(json.dumps({"decision": res["decision"], "job_dir": res["job_dir"]}, ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
