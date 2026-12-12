"""Stream the CC0 puzzle export through the trusted bundled native Zstandard decoder.

Node's experimental Zstandard stream can finish with zero output on this export.
The native streaming API avoids buffering the multi-gigabyte uncompressed database.
"""
import ctypes
import os
import pathlib
import sys
import urllib.request


class Buffer(ctypes.Structure):
    _fields_ = [("data", ctypes.c_void_p), ("size", ctypes.c_size_t), ("pos", ctypes.c_size_t)]


def main(dll_path: str) -> None:
    native_path = pathlib.Path(dll_path).resolve(strict=True)
    with os.add_dll_directory(str(native_path.parent)):
        zstd = ctypes.CDLL(str(native_path))
    zstd.ZSTD_createDStream.restype = ctypes.c_void_p
    zstd.ZSTD_initDStream.argtypes = [ctypes.c_void_p]
    zstd.ZSTD_initDStream.restype = ctypes.c_size_t
    zstd.ZSTD_decompressStream.argtypes = [ctypes.c_void_p, ctypes.POINTER(Buffer), ctypes.POINTER(Buffer)]
    zstd.ZSTD_decompressStream.restype = ctypes.c_size_t
    zstd.ZSTD_isError.argtypes = [ctypes.c_size_t]
    zstd.ZSTD_isError.restype = ctypes.c_uint
    zstd.ZSTD_freeDStream.argtypes = [ctypes.c_void_p]
    decoder = zstd.ZSTD_createDStream()
    if not decoder:
        raise RuntimeError("Cannot create native Zstandard stream")
    try:
        if zstd.ZSTD_isError(zstd.ZSTD_initDStream(decoder)):
            raise RuntimeError("Cannot initialize native Zstandard stream")
        request = urllib.request.Request("https://database.lichess.org/lichess_db_puzzle.csv.zst")
        with urllib.request.urlopen(request, timeout=90) as response:
            while data := response.read(128 * 1024):
                raw = ctypes.create_string_buffer(data)
                source = Buffer(ctypes.cast(raw, ctypes.c_void_p), len(data), 0)
                while source.pos < source.size:
                    target = ctypes.create_string_buffer(256 * 1024)
                    output = Buffer(ctypes.cast(target, ctypes.c_void_p), len(target), 0)
                    result = zstd.ZSTD_decompressStream(decoder, ctypes.byref(output), ctypes.byref(source))
                    if zstd.ZSTD_isError(result):
                        raise RuntimeError("The public puzzle download is not a valid Zstandard frame")
                    if output.pos:
                        sys.stdout.buffer.write(target.raw[:output.pos])
                        sys.stdout.buffer.flush()
    except (BrokenPipeError, OSError) as error:
        # The selector intentionally closes its pipe once all theme quotas are full.
        if isinstance(error, BrokenPipeError):
            return
        raise
    finally:
        zstd.ZSTD_freeDStream(decoder)


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
