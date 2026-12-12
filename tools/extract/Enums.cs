using System;
using System.IO;
using System.Linq;
using System.Reflection;

public static class Enums
{
    public static void Main(string[] args)
    {
        var dir = args[0];
        AppDomain.CurrentDomain.AssemblyResolve += (s, e) =>
        {
            var p = Path.Combine(dir, new AssemblyName(e.Name).Name + ".dll");
            return File.Exists(p) ? Assembly.LoadFrom(p) : null;
        };
        var asm = Assembly.LoadFrom(Path.Combine(dir, "Assembly-CSharp.dll"));
        Type[] types;
        try { types = asm.GetTypes(); } catch (ReflectionTypeLoadException e) { types = e.Types.Where(t => t != null).ToArray(); }
        var wanted = args.Skip(1).Select(a => a.Split('=')).ToArray();
        using (var w = new StreamWriter("enums.tsv"))
        {
            foreach (var pair in wanted)
            {
                var label = pair[0];
                var simple = pair[1];
                var matches = types.Where(t => t.IsEnum && (t.FullName.EndsWith("." + simple) || t.FullName.EndsWith("+" + simple) || t.FullName == simple)).ToArray();
                if (matches.Length == 0) { Console.WriteLine("missing " + simple); continue; }
                var t0 = matches[0];
                foreach (var v in Enum.GetValues(t0))
                {
                    w.WriteLine(label + "\t" + t0.FullName + "\t" + v + "\t" + Convert.ToInt64(v));
                }
            }
        }
    }
}
