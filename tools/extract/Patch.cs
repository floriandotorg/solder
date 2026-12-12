using System.Linq;
using Mono.Cecil;
using Mono.Cecil.Cil;

public static class Patch
{
    public static void Main(string[] args)
    {
        var resolver = new DefaultAssemblyResolver();
        resolver.AddSearchDirectory(args[0]);
        var asm = AssemblyDefinition.ReadAssembly(System.IO.Path.Combine(args[0], "Assembly-CSharp.dll"), new ReaderParameters { AssemblyResolver = resolver });
        int n = 0;
        foreach (var type in asm.MainModule.GetTypes())
        {
            foreach (var m in type.Methods.Where(m => m.IsConstructor && m.IsStatic && m.HasBody))
            {
                m.Body.Instructions.Clear();
                m.Body.ExceptionHandlers.Clear();
                m.Body.Variables.Clear();
                m.Body.GetILProcessor().Append(Instruction.Create(OpCodes.Ret));
                ++n;
            }
        }
        asm.Write(args[1]);
        System.Console.WriteLine("patched " + n);
    }
}
