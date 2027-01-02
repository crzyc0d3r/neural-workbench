"""In-memory Python rename. Parse and bind source, never import workspace modules."""
import ast
import json
import keyword
import re
import resource
import sys

# The parent also bounds input and wall time. ASTs can be much larger than source.
resource.setrlimit(resource.RLIMIT_AS, (768 << 20, 768 << 20))
request = json.load(sys.stdin.buffer)
target = request["target"]
old = target["name"]
new = request["new_name"]


def fail(message):
    print(json.dumps({"error": message}))
    raise SystemExit


if not new.isidentifier() or keyword.iskeyword(new) or new == "__debug__":
    fail("Choose a valid, non-reserved Python identifier.")
if target["kind"] == "method" and (old.startswith("__") or new.startswith("__")):
    fail("Renaming Python special or name-mangled methods requires a manual review.")


class Scope:
    def __init__(self, owner, parent=None):
        self.owner = owner
        self.parent = parent
        self.names = {}
        self.outer = set()

    def bind(self, name, value):
        # Reassignment and conditional imports are ambiguous, even if only one
        # branch would execute at runtime.
        if isinstance(value, str) and self.names.get(name) == value:
            return  # import pkg.a, pkg.b binds the same package twice
        self.names[name] = value if name not in self.names else None

    def lookup(self, name):
        current = self
        while current:
            if name in current.names and name not in current.outer:
                return current.names[name]
            current = current.parent
            # A function defined in a class does not close over the class dict.
            while current and isinstance(current.owner, ast.ClassDef):
                current = current.parent
        return None


def module_name(path):
    return path.rsplit(".", 1)[0].replace("/", ".").removesuffix(".__init__")


class Index(ast.NodeVisitor):
    def __init__(self, path, source):
        self.path = path
        self.content = source.encode()
        self.starts = [0] + [m.end() for m in re.finditer(b"\n", self.content)]
        self.module = module_name(path)
        self.package = self.module if path.endswith("/__init__.py") else self.module.rpartition(".")[0]
        self.nodes = []
        self.edits = set()
        self.root = self.scope = Scope(ast.parse(source, filename=path))
        self.visit(self.root.owner)

    def visit(self, node):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef,
                             ast.Name, ast.Attribute, ast.Global, ast.Nonlocal)):
            self.nodes.append((node, self.scope))
        super().visit(node)

    def visit_Name(self, node):
        if not isinstance(node.ctx, ast.Load):
            self.scope.bind(node.id, None)

    def visit_Assign(self, node):
        # Track simple constructor assignments through a single, unambiguous
        # binding only. Reassignments invalidate receiver inference.
        if isinstance(node.value, ast.Call) and all(isinstance(t, ast.Name) for t in node.targets):
            for assigned in node.targets:
                self.scope.bind(assigned.id, (node.value, self.scope))
            self.visit(node.value)
        else:
            self.generic_visit(node)

    def visit_AnnAssign(self, node):
        if isinstance(node.target, ast.Name):
            receiver = node.value if isinstance(node.value, ast.Call) else node.annotation
            self.scope.bind(node.target.id, (receiver, self.scope))
            self.visit(node.annotation)
            if node.value:
                self.visit(node.value)
        else:
            self.generic_visit(node)

    def visit_Global(self, node):
        self.scope.outer.update(node.names)

    visit_Nonlocal = visit_Global

    def visit_ImportFrom(self, node):
        name = node.module or ""
        if node.level:
            parts = self.package.split(".")
            name = ".".join(filter(None, parts[:len(parts) - node.level + 1] + [name]))
        for alias in node.names:
            self.nodes.append((alias, self.scope))
            alias.module = name
            self.scope.bind(alias.asname or alias.name, alias)

    def visit_Import(self, node):
        for alias in node.names:
            name = alias.name.split(".")[0]
            self.scope.bind(alias.asname or name, alias.name if alias.asname else name)

    def visit_ClassDef(self, node):
        self.scope.bind(node.name, node)
        for expr in node.bases + node.keywords + node.decorator_list:
            self.visit(expr)
        self.scope = node.body_scope = Scope(node, self.scope)
        for stmt in node.body:
            self.visit(stmt)
        self.scope = self.scope.parent

    def visit_FunctionDef(self, node):
        if not isinstance(node, ast.Lambda):
            self.scope.bind(node.name, node)
            for decorator in node.decorator_list:
                self.visit(decorator)
            if node.returns:
                self.visit(node.returns)
        self.visit(node.args)  # defaults and annotations see the enclosing scope
        parent = self.scope.owner
        self.scope = Scope(node, self.scope)
        args = node.args
        positional = args.posonlyargs + args.args
        method = isinstance(parent, ast.ClassDef) and not isinstance(node, ast.Lambda)
        if method and any(isinstance(d, ast.Name) and d.id == "staticmethod" for d in node.decorator_list):
            method = False
        for arg in positional + args.kwonlyargs + [args.vararg, args.kwarg]:
            if arg:
                value = (arg.annotation, self.scope.parent) if arg.annotation else None
                if method and positional and arg is positional[0] and arg.arg in ("self", "cls"):
                    value = parent
                self.scope.bind(arg.arg, value)
        for stmt in node.body if isinstance(node.body, list) else [node.body]:
            self.visit(stmt)
        self.scope = self.scope.parent

    visit_AsyncFunctionDef = visit_Lambda = visit_FunctionDef

    def visit_ListComp(self, node):
        self.visit(node.generators[0].iter)
        self.scope = Scope(node, self.scope)
        for index, gen in enumerate(node.generators):
            if index:
                self.visit(gen.iter)
            self.visit(gen.target)
            for expr in gen.ifs:
                self.visit(expr)
        for expr in [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]:
            self.visit(expr)
        self.scope = self.scope.parent

    visit_DictComp = visit_SetComp = visit_GeneratorExp = visit_ListComp

    def visit_ExceptHandler(self, node):
        if node.name:
            self.scope.bind(node.name, None)
        self.generic_visit(node)

    def visit_MatchAs(self, node):
        if node.name:
            self.scope.bind(node.name, None)
        self.generic_visit(node)

    visit_MatchStar = visit_MatchAs

    def visit_MatchMapping(self, node):
        if node.rest:
            self.scope.bind(node.rest, None)
        self.generic_visit(node)

    def visit_NamedExpr(self, node):
        # Walrus assignments inside comprehensions bind outside the implicit
        # comprehension scope.
        scope = self.scope
        while isinstance(scope.owner, (ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp)):
            scope = scope.parent
        scope.bind(node.target.id, None)
        self.visit(node.value)

    def offset(self, node):
        return self.starts[node.lineno - 1] + node.col_offset

    def edit(self, offset):
        if self.content[offset:offset + len(old)] != old.encode():
            fail("Could not verify a Python identifier span.")
        self.edits.add(offset)


# Match explicit module names and the common src/ package layout.
modules = {}
for path, source in request["files"].items():
    try:
        index = Index(path, source)
    except (SyntaxError, ValueError):
        fail("Fix Python syntax errors in " + path + " before renaming.")
    if index.module in modules:
        fail("Multiple synced Python sources resolve to module " + index.module)
    modules[index.module] = index


def member(owner, name):
    if isinstance(owner, str):
        index = modules.get(owner) or modules.get("src." + owner)
        if index and name in index.root.names:
            return index.root.names[name]
        return owner + "." + name if owner else name
    if isinstance(owner, ast.ClassDef):
        return owner.body_scope.names.get(name)
    return None


def dereference(value, preserve_alias=False):
    seen = set()
    while isinstance(value, ast.alias):
        if value in seen or (preserve_alias and value.asname):
            return None
        seen.add(value)
        value = member(value.module, value.name)
    return value


def owner_of(expr, scope, depth=0):
    if depth > 32:
        return None
    if isinstance(expr, ast.Name):
        value = dereference(scope.lookup(expr.id))
        if isinstance(value, tuple):
            receiver = owner_of(*value, depth + 1)
            return receiver if isinstance(receiver, ast.ClassDef) else None
        return value
    if isinstance(expr, ast.Attribute):
        return dereference(member(owner_of(expr.value, scope, depth + 1), expr.attr))
    if isinstance(expr, ast.Call):
        constructor = owner_of(expr.func, scope, depth + 1)
        if isinstance(constructor, ast.ClassDef):
            return constructor
    return None


file = modules.get(module_name(target["path"]))
if file is None:
    fail("Missing indexed Python source.")
matches = [(n, s) for n, s in file.nodes if isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
           and n.name == old and n.lineno == target["line"]]
if len(matches) != 1:
    fail("Could not uniquely identify the Python declaration.")
binding, namespace = matches[0]
if namespace.names.get(old) is not binding:
    fail("The Python name is defined or assigned more than once in its scope.")
header = re.compile(rb"(?:async\s+)?(?:def|class)\s+").match(file.content, file.offset(binding))
if not header:
    fail("Could not verify Python declaration syntax.")
file.edit(header.end())


def refers(value):
    return dereference(value, preserve_alias=True) is binding


def collision():
    fail("The new name would conflict with another Python binding or capture an existing reference.")


if new in namespace.names:
    collision()
for index in modules.values():
    for node, scope in index.nodes:
        if isinstance(node, ast.alias):
            if node.name == "*" and refers(member(node.module, old)):
                fail("Replace wildcard imports of this symbol with explicit imports before renaming.")
            if node.name == old and refers(member(node.module, old)):
                if not node.asname and (new in scope.names or scope.names.get(old) is not node):
                    collision()
                index.edit(index.offset(node))
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            if node.id == old and refers(scope.lookup(old)):
                cursor = scope
                while cursor:
                    if new in cursor.names:
                        collision()
                    if old in cursor.names:
                        break
                    cursor = cursor.parent
                index.edit(index.offset(node))
            elif node.id == new and refers(scope.lookup(old)) and new not in scope.names:
                collision()
        elif isinstance(node, ast.Attribute) and node.attr in (old, new):
            owner = owner_of(node.value, scope)
            if refers(member(owner, old)):
                if node.attr == new:
                    collision()
                if not isinstance(node.ctx, ast.Load):
                    fail("This attribute is also assigned dynamically. Review it manually.")
                index.edit(index.starts[node.end_lineno - 1] + node.end_col_offset - len(old))
        elif isinstance(node, (ast.Global, ast.Nonlocal)) and {old, new}.intersection(node.names):
            if refers(scope.lookup(old)):
                fail("Review explicit global or nonlocal declarations before renaming.")

files = []
total = 0
for index in modules.values():
    if not index.edits:
        continue
    total += len(index.edits)
    if total > 10000:
        fail("Rename exceeds 10,000 references.")
    edits = [{"start": pos, "after": new} for pos in sorted(index.edits)]
    files.append({"path": index.path, "edits": edits})
print(json.dumps({
    "files": files,
    "warnings": ["Only statically bound Python references are included. Check dynamic receivers, inheritance, string exports and external callers separately."],
}))
