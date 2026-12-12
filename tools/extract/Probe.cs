using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Serialization;
using System.Collections.Generic;

public static class Probe
{
    static FieldInfo FindField(Type t, string name)
    {
        for (var c = t; c != null; c = c.BaseType)
        {
            var f = c.GetField(name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly);
            if (f != null) return f;
        }
        return null;
    }

    public static int Main(string[] args)
    {
        var dir = args[0];
        AppDomain.CurrentDomain.AssemblyResolve += (s, e) =>
        {
            var p = Path.Combine(dir, new AssemblyName(e.Name).Name + ".dll");
            return File.Exists(p) ? Assembly.LoadFrom(p) : null;
        };
        var asm = Assembly.LoadFrom(Path.Combine(dir, "Assembly-CSharp.dll"));
        var logicType = asm.GetType("Assets.Scripts.Objects.Motherboards.LogicType");
        var slotType = asm.GetType("Assets.Scripts.Objects.Motherboards.LogicSlotType");
        var gm = asm.GetType("Assets.Scripts.GameManager");
        var gsField = gm.GetField("_gameState", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public);
        var gsType = gsField.FieldType;
        Console.Error.WriteLine("GameState values: " + string.Join(",", Enum.GetNames(gsType)));
        foreach (var gv in Enum.GetValues(gsType)) { if (gv.ToString() != "Running") { gsField.SetValue(null, gv); break; } }
        var ltValues = Enum.GetValues(logicType).Cast<object>().ToArray();
        var stValues = Enum.GetValues(slotType).Cast<object>().ToArray();
        var output = new List<string>();
        foreach (var line in File.ReadAllLines(args[1]))
        {
            var parts = line.Split('\t');
            var type = asm.GetType(parts[1]);
            if (type == null) { output.Add(parts[0] + "\tNOTYPE"); continue; }
            object obj;
            try { obj = FormatterServices.GetUninitializedObject(type); }
            catch (Exception e) { output.Add(parts[0] + "\tNOINST " + e.GetType().Name); continue; }
            foreach (var kv in parts[2].Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (kv.Contains("#len=")) continue;
                var eq = kv.IndexOf('=');
                var f = FindField(type, kv.Substring(0, eq));
                if (f == null) continue;
                var v = kv.Substring(eq + 1);
                try
                {
                    if (f.FieldType == typeof(bool)) f.SetValue(obj, v == "1" || v == "True");
                    else if (f.FieldType == typeof(int)) f.SetValue(obj, (int)double.Parse(v, System.Globalization.CultureInfo.InvariantCulture));
                    else if (f.FieldType == typeof(float)) f.SetValue(obj, float.Parse(v, System.Globalization.CultureInfo.InvariantCulture));
                    else if (f.FieldType == typeof(double)) f.SetValue(obj, double.Parse(v, System.Globalization.CultureInfo.InvariantCulture));
                    else if (f.FieldType.IsEnum) f.SetValue(obj, Enum.ToObject(f.FieldType, (int)double.Parse(v, System.Globalization.CultureInfo.InvariantCulture)));
                }
                catch { }
            }
            for (var c = type; c != null; c = c.BaseType)
            {
                foreach (var f in c.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly))
                {
                    if (f.GetValue(obj) != null) continue;
                    var ft = f.FieldType;
                    if (ft.IsGenericType && ft.GetGenericTypeDefinition() == typeof(List<>))
                    {
                        try
                        {
                            var list = (System.Collections.IList)Activator.CreateInstance(ft);
                            var et = ft.GetGenericArguments()[0];
                            if (f.Name == "BuildStates") list.Add(et.IsValueType ? Activator.CreateInstance(et) : FormatterServices.GetUninitializedObject(et));
                            f.SetValue(obj, list);
                        }
                        catch { }
                    }
                }
            }
            var canRead = type.GetMethod("CanLogicRead", new[] { logicType });
            var canWrite = type.GetMethod("CanLogicWrite", new[] { logicType });
            var canReadSlot = type.GetMethod("CanLogicRead", new[] { slotType, typeof(int) });
            if (canRead == null) { output.Add(parts[0] + "\tNOLOGIC"); continue; }
            var r = new List<string>(); var w = new List<string>(); var err = new List<string>(); var sr = new List<string>();
            foreach (var lt in ltValues)
            {
                try { if ((bool)canRead.Invoke(obj, new[] { lt })) r.Add(lt.ToString()); }
                catch (TargetInvocationException e) { err.Add("R:" + lt + ":" + e.InnerException.GetType().Name + (e.InnerException is TypeInitializationException ? "[" + ((TypeInitializationException)e.InnerException).TypeName + ":" + e.InnerException.InnerException?.GetType().Name + ":" + e.InnerException.InnerException?.Message + "]" : "")); }
                try { if (canWrite != null && (bool)canWrite.Invoke(obj, new[] { lt })) w.Add(lt.ToString()); }
                catch (TargetInvocationException e) { err.Add("W:" + lt + ":" + e.InnerException.GetType().Name); }
            }
            if (canReadSlot != null)
            {
                foreach (var st in stValues)
                {
                    try { if ((bool)canReadSlot.Invoke(obj, new[] { st, (object)0 })) sr.Add(st.ToString()); }
                    catch (TargetInvocationException e) { err.Add("S:" + st + ":" + e.InnerException.GetType().Name); }
                }
            }
            output.Add(parts[0] + "\tOK\t" + string.Join(",", r) + "\t" + string.Join(",", w) + "\t" + string.Join(",", sr) + "\t" + string.Join(",", err.Take(40)));
        }
        File.WriteAllLines(args[2], output);
        return 0;
    }
}
