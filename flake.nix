{
  description = "Discovery-first, policy-aware MCP server for Nix";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      source = nixpkgs.lib.cleanSourceWith {
        src = self;
        filter = path: type:
          let name = builtins.baseNameOf path;
          in !(builtins.elem name [ ".codex" "node_modules" "dist" "result" ]
            || nixpkgs.lib.hasPrefix "result-" name);
      };
    in {
      packages = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          package = pkgs.buildNpmPackage {
            pname = "nix-mcp";
            version = "2.0.0";
            src = source;
            npmDeps = pkgs.importNpmLock { npmRoot = self; };
            npmConfigHook = pkgs.importNpmLock.npmConfigHook;
            npmBuildScript = "build";
            nativeBuildInputs = [ pkgs.makeWrapper ];
            postInstall = ''
              wrapProgram $out/bin/nix-mcp \
                --prefix PATH : ${nixpkgs.lib.makeBinPath [ pkgs.nix pkgs.git pkgs.which ]}
            '';
            meta = {
              description = "Discovery-first, policy-aware MCP server for Nix";
              homepage = "https://github.com/Digimuoto/nix-mcp";
              license = nixpkgs.lib.licenses.mit;
              mainProgram = "nix-mcp";
            };
          };
        in {
          default = package;
          nix-mcp = package;
        });

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.default}/bin/nix-mcp";
          meta.description = "Run nix-mcp over stdio";
        };
      });

      checks = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
        in {
          package = self.packages.${system}.default;
          tests = pkgs.runCommand "nix-mcp-tests" {
            nativeBuildInputs = [ pkgs.nodejs_22 pkgs.nix pkgs.git pkgs.which ];
            NIX_MCP_SKIP_REAL_NIX = "1";
          } ''
            cp -r ${source} source
            chmod -R u+w source
            cd source
            cp -r ${self.packages.${system}.default}/lib/node_modules/nix-mcp/dist ./dist
            ln -s ${self.packages.${system}.default}/lib/node_modules/nix-mcp/node_modules node_modules
            node --test test/*.test.mjs
            node test/discovery-bench.mjs
            touch $out
          '';
        });

      devShells = forAllSystems (system:
        let pkgs = import nixpkgs { inherit system; };
        in { default = pkgs.mkShell { packages = [ pkgs.nodejs_22 pkgs.nix pkgs.git pkgs.which ]; }; });
    };
}
