# frozen_string_literal: true

# This repo is its own tap. Once a release publishes, its workflow opens a pull request writing
# version and both sha256 here, so a tagged commit still carries the previous release's values.
class Crisol < Formula
  desc "Run one Task in a container, unattended, and get back exactly one branch"
  homepage "https://github.com/matiinchauspe/crisol"
  version "0.4.0"
  license "MIT"

  depends_on :macos

  if Hardware::CPU.arm?
    url "https://github.com/matiinchauspe/crisol/releases/download/v#{version}/crisol-darwin-arm64"
    sha256 "8e497ddbbb051e7f01bfbb89c7c3e6e9213ec13c9e4d134aebda614b7a133000"
  else
    url "https://github.com/matiinchauspe/crisol/releases/download/v#{version}/crisol-darwin-x64"
    sha256 "4c284a2e0962a97dc00d2b9e3f0bee6d636d5e36183e5d68e9c0fa589ec18180"
  end

  def install
    bin.install Dir["crisol-darwin-*"].first => "crisol"
  end

  def caveats
    <<~EOS
      Crisol needs a running Docker engine (OrbStack, Docker Desktop or Colima).
      Then: `crisol auth` once, and `crisol init` in each repo you run it on.
    EOS
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/crisol --version").strip
  end
end
