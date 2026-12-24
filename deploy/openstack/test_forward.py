import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest
import uuid

worker = runpy.run_path(str(Path(__file__).with_name("operator-forward")))


class ForwardTests(unittest.TestCase):
    def test_proof_bound_to_host_and_instance(self):
        grant = ("8.8.8.8", str(uuid.uuid4()), "a"*64)
        digest = hashlib.sha256(f"{grant[2]}/{grant[1]}/key\n".encode()).hexdigest()+"  -\n"
        self.assertTrue(worker["verify"](grant, "key", digest))
        self.assertFalse(worker["verify"](grant, "changed", digest))
        self.assertFalse(worker["verify"]((grant[0], str(uuid.uuid4()), grant[2]), "key", digest))

    def test_grant_scope(self):
        with tempfile.TemporaryDirectory() as root:
            instance = str(uuid.uuid4())
            path = Path(root, instance + ".json")
            for ip in ("127.0.0.1", "169.254.169.254", "10.0.0.3", "::1", "224.1.1.1", "invalid"):
                path.write_text(json.dumps(dict(id=instance, ip=ip, proof="b"*64)))
                with self.assertRaises(ValueError):
                    worker["grant"](path)
            path.write_text(json.dumps(dict(id=str(uuid.uuid4()), ip="8.8.8.8", proof="b"*64)))
            with self.assertRaises(ValueError):
                worker["grant"](path)


if __name__ == "__main__":
    unittest.main()
