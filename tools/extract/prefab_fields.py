import json
import os
import re
import sys

import UnityPy
from UnityPy.helpers.TypeTreeGenerator import TypeTreeGenerator

data_dir, english_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
thing_keys = set(re.findall(r"<RecordThing>\s*<Key>(\w+)</Key>", open(english_path, encoding="utf-8").read()))
env = UnityPy.load(*[os.path.join(data_dir, f) for f in ["globalgamemanagers", "globalgamemanagers.assets", "resources.assets"]])
resources = next(f for name, f in env.files.items() if name.endswith("resources.assets"))

generator = TypeTreeGenerator(resources.unity_version)
managed = os.path.join(data_dir, "Managed")
for dll in sorted(os.listdir(managed)):
    if dll.endswith(".dll"):
        try:
            generator.load_dll(open(os.path.join(managed, dll), "rb").read())
        except Exception:
            pass

game_objects = {pid: o.read().m_Name for pid, o in resources.objects.items() if o.type.name == "GameObject"}
script_cache = {}


def script_of(pptr):
    key = (pptr.m_FileID, pptr.m_PathID)
    if key not in script_cache:
        script = pptr.read()
        namespace = script.m_Namespace + "." if script.m_Namespace else ""
        script_cache[key] = (namespace + script.m_ClassName, script.m_AssemblyName)
    return script_cache[key]


selected = []
for pid, obj in resources.objects.items():
    if obj.type.name != "MonoBehaviour":
        continue
    try:
        behaviour = obj.read(check_read=False)
        if behaviour.m_GameObject.m_FileID != 0:
            continue
        name = game_objects.get(behaviour.m_GameObject.m_PathID)
        if name not in thing_keys:
            continue
        cls, assembly = script_of(behaviour.m_Script)
    except Exception:
        continue
    selected.append((obj, name, cls, assembly))

env.typetree_generator = generator
result = {}
for obj, name, cls, assembly in selected:
    try:
        tree = obj.read_typetree(generator.get_nodes_up(assembly or "Assembly-CSharp", cls))
    except Exception:
        continue
    if not isinstance(tree, dict) or "PrefabName" not in tree:
        continue
    fields = {}
    for key, value in tree.items():
        if key.startswith("m_"):
            continue
        if isinstance(value, (bool, int, float, str)):
            fields[key] = value
        elif isinstance(value, list):
            fields[key + "#len"] = len(value)
    result[name] = {"class": cls, "fields": fields}

json.dump(result, open(out_path, "w"))
print(f"prefabs with Thing component: {len(result)}")
