import asyncio
import json
import os
import sys
from dataclasses import dataclass
from typing import AsyncIterator

MAX_LINE = 64 * 1024


def reply(kind, **fields):
    data = json.dumps({"type": kind, **fields}, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(data) > MAX_LINE:
        raise ValueError("Response exceeds 64 KiB")
    sys.stdout.buffer.write(data + b"\n")
    sys.stdout.buffer.flush()


class Counter:
    def __init__(self):
        self.total = 0
        self.revision = 0
        self.items = 0
        self.streams = 0
        self.updated = asyncio.Condition()

    async def call(self, verb, value):
        if verb == "add":
            async with self.updated:
                self.total += value
                self.revision += 1
                self.updated.notify_all()
            return self.total
        if verb == "status":
            return {
                "pid": os.getpid(),
                "total": self.total,
                "updates": self.revision,
                "items": self.items,
                "streams": self.streams,
            }
        raise ValueError("Unknown unary verb")

    async def stream(self, verb, value):
        self.streams += 1
        try:
            if verb == "count":
                for number in range(1, value + 1):
                    self.items += 1
                    yield number
            elif verb == "watch":
                revision = self.revision
                while True:
                    async with self.updated:
                        await self.updated.wait_for(lambda: self.revision != revision)
                        revision, total = self.revision, self.total
                    self.items += 1
                    yield total
            else:
                raise ValueError("Unknown streaming verb")
        finally:
            self.streams -= 1


@dataclass
class Operation:
    iterator: AsyncIterator | None = None
    task: asyncio.Task | None = None


async def serve():
    counter = Counter()
    operations = {}

    async def perform(request_id, operation, request):
        try:
            if operation.iterator is None:
                value = await counter.call(request["verb"], request["input"])
                reply("value", id=request_id, value=value)
            else:
                item = await anext(operation.iterator)
                reply("item", id=request_id, value=item)
                return
        except StopAsyncIteration:
            reply("end", id=request_id)
        except Exception:
            reply("error", id=request_id)
            if operation.iterator is not None:
                await operation.iterator.aclose()
        operations.pop(request_id, None)

    async def cancel(request_id):
        operation = operations.pop(request_id, None)
        if operation is None:
            return
        if operation.task is not None and not operation.task.done():
            operation.task.cancel()
            await asyncio.gather(operation.task, return_exceptions=True)
        if operation.iterator is not None:
            await operation.iterator.aclose()

    reply("ready", version=1)
    try:
        while line := await asyncio.to_thread(sys.stdin.buffer.readline, MAX_LINE + 2):
            if len(line) > MAX_LINE + 1 or not line.endswith(b"\n"):
                raise ValueError("Invalid request length")
            request = json.loads(line)
            request_id, kind = request["id"], request["type"]
            if kind == "cancel":
                await cancel(request_id)
                reply("cancelled", id=request_id)
                continue
            if kind == "next":
                operation = operations[request_id]
                if operation.iterator is None or not operation.task.done():
                    raise ValueError("Stream already has a pending pull")
            elif kind in {"call", "start"} and request_id not in operations:
                iterator = counter.stream(request["verb"], request["input"]) if kind == "start" else None
                operation = operations[request_id] = Operation(iterator)
            else:
                raise ValueError("Invalid request")
            operation.task = asyncio.create_task(perform(request_id, operation, request))
    finally:
        for request_id in list(operations):
            await cancel(request_id)


if __name__ == "__main__":
    asyncio.run(serve())
